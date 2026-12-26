
import { indexOfTs, runBacktest } from "../backtest";
import { bootstrapSharpeCI, dsr, permutationTest } from "../stats";
import { runStress } from "../stress";
import { adaptiveTrials, tune, tuneWithConfigs, type CoSymbol } from "../tune";
import { walkForward, walkForwardPurged, type WfReport } from "../walkforward";
import { validateStrategy } from "../dsl";
import { computePbo, paramStability, suggestEmbargo } from "../rigor";
import { computeCapacity } from "../capacity";
import { regimeBreakdown } from "../regime";
import { informationCoefficient, forwardReturns } from "../ic";
import { buildSignalMatrix, usedSignals, hasData } from "../signals";
import { tfScale, type Bars } from "../types";
import type { GauntletInputs, GauntletReport, StageOutcome } from "./types";
import { maxIndicatorLookback } from "./lookback";
import { downsampleCurve } from "./curves";
import { optsFor, mergePortfolio, seriesStats } from "./stats";
import { applyRiskTilt, attachMonteCarlo } from "./objective";
import { medianParams, sliceBars, summarizeWf, slimStress, fmtUsd } from "./helpers";
import { dedupeConfigs, proxyConfigGrid, labelsForTimestamps, worstRegimeName } from "./pbo-regime";
import { runShadowRigor } from "./shadow";

export function runGauntlet(g: GauntletInputs): GauntletReport {
  const stages: StageOutcome[] = [];
  const metrics: GauntletReport["metrics"] = {};
  const t0 = () => Date.now();
  const curves: GauntletReport["curves"] = {};
  // BOOK-GATE SUPPORT: once S4 builds the deployed-portfolio OOS stream we carry
  // it so even a candidate that FAILS the standalone S5 hurdle still exposes its
  // OOS stream — the book-marginal gate evaluates these as candidate book sleeves
  // (a genuinely-positive 0.7-0.9 sleeve is a good book component even if it fails
  // 1.9 standalone). Pre-S4 failures carry nothing (no portfolio yet).
  let portCarry: { t: number[]; ret: number[] } | undefined;
  const fail = (stage: string, reason: string, started: number, detail?: unknown): GauntletReport => {
    stages.push({ stage, passed: false, reason, detail, durationMs: Date.now() - started });
    return { passed: false, failedStage: stage, failedReason: reason, stages, metrics, curves, portfolioOos: portCarry };
  };

  const { doc, primary, floors } = g;
  const opts = optsFor(primary.symbol, primary.tf);
  const scaleT = tfScale(primary.tf);
  const sealI = indexOfTs(primary.t, g.sealTs); // first sealed index
  const devEndI = sealI - 1;
  if (devEndI < Math.floor(opts.ppy * 0.6)) throw new Error("not enough pre-seal data");

  // ---- S0 static ----------------------------------------------------------
  let started = t0();
  const errors = validateStrategy(doc);
  if (errors.length) return fail("S0-static", errors.join("; "), started);
  stages.push({ stage: "S0-static", passed: true, durationMs: Date.now() - started });

  // ---- S2 train fit (first 70% of pre-seal data) --------------------------
  started = t0();
  const trainEndI = Math.floor(devEndI * 0.7);
  const fit = tune(doc, primary, opts, { startI: 1, endI: trainEndI }, adaptiveTrials(doc, 50), 11);
  metrics.trainSharpe = fit.sharpe;
  const years = trainEndI / opts.ppy;
  const tradesPerYear = fit.trades / Math.max(0.1, years);
  const minTradesYr = Math.ceil(floors.trainMinTradesPerYear * scaleT);
  if (fit.sharpe < floors.trainMinSharpe) return fail("S2-train", `train sharpe ${fit.sharpe.toFixed(2)} < ${floors.trainMinSharpe}`, started, fit);
  if (tradesPerYear < minTradesYr) return fail("S2-train", `${tradesPerYear.toFixed(0)} trades/yr < ${minTradesYr} (tf ${primary.tf})`, started, fit);
  const trainRes = runBacktest(doc, primary, fit.params, opts, { startI: 1, endI: trainEndI });
  if (trainRes.metrics.maxDD < floors.trainMaxDD) return fail("S2-train", `train maxDD ${(trainRes.metrics.maxDD * 100).toFixed(0)}% worse than ${floors.trainMaxDD * 100}%`, started, fit);
  stages.push({ stage: "S2-train", passed: true, durationMs: Date.now() - started, detail: { sharpe: fit.sharpe, tradesPerYear } });
  g.log?.(`S2 pass sharpe=${fit.sharpe.toFixed(2)}`);

  // ---- CALIBRATION PASS: walk-forward selector (purged+embargoed is binding) --
  // The purge window = the strategy's largest indicator lookback (resolved at the
  // train-fit params); the embargo additionally skips ~1% of bars. With this on,
  // the BINDING S3/S4 floors reference the leakage-cleaned OOS estimate. Escape
  // hatch: binding.purgedWf=false reverts to the legacy leaky walkForward.
  const usePurged = g.binding?.purgedWf === true;
  const wfLookback = maxIndicatorLookback(doc, fit.params);
  const wfEmbargo = suggestEmbargo(devEndI, wfLookback);

  // ---- MULTI-SYMBOL TUNING SUBSET (root fix, 2026-06-23) -------------------
  // Param selection inside the S3/S4 re-tuning now optimises for cross-symbol
  // robustness, not BTC-primary alone, so params are no longer BTC-overfit by
  // construction (cross-symbol used to be seen only at S4 — too late to steer).
  // COMPUTE: each tune eval runs ~(1+|subset|) backtests, so we tune on a 2-symbol
  // SAME-TF subset (3 series/eval) and let S4 validate on ALL 5 — keeping cost ~3x
  // per eval rather than 5-6x. We also trim the tune-trial budget (S3 40->26, S4
  // 25->16) so net wall-time stays ~1.5-2x the old single-symbol cost instead of
  // 3x. Subset = the first up-to-2 same-tf "others"; if none exist (no panel),
  // cosymbols is empty and behaviour is exactly the legacy single-symbol tune.
  const sameTfOthers = g.others.filter((b) => b.tf === primary.tf);
  const tuneSubset: CoSymbol[] = sameTfOthers.slice(0, 2).map((b) => ({ bars: b, opts: optsFor(b.symbol, b.tf) }));
  const MS_TUNE = tuneSubset.length > 0;
  g.log?.(`multi-symbol tuning: ${MS_TUNE ? `${tuneSubset.length + 1} symbols (primary + ${tuneSubset.length} subset)` : "off (no same-tf panel)"}`);

  // runWf: when `co` is passed, the per-window re-tune selects cross-symbol-robust
  // params; the WF is still SCORED on its own `bars` (single-symbol OOS), so every
  // S3/S4 floor reads the same metric as before — only param SELECTION changed.
  const runWf = (bars: Bars, oOpts: ReturnType<typeof optsFor>, c: { trainMonths: number; stepMonths: number; tuneTrials: number; endTs: number }, co?: CoSymbol[]): WfReport =>
    usePurged
      ? walkForwardPurged(doc, bars, oOpts, { ...c, purgeWindow: wfLookback, embargo: wfEmbargo, cosymbols: co })
      : walkForward(doc, bars, oOpts, { ...c, cosymbols: co });
  if (usePurged) g.log?.(`WF=purged purge=${wfLookback} embargo=${wfEmbargo}`);

  // ---- S3 walk-forward with re-tuning (pre-seal only) ---------------------
  started = t0();
  // S3 tunes the PRIMARY but selects params robust across the subset (multi-symbol).
  const wf = runWf(primary, opts, { trainMonths: 12, stepMonths: 1, tuneTrials: MS_TUNE ? 26 : 40, endTs: g.sealTs }, tuneSubset);
  metrics.wfPooledSharpe = wf.pooledSharpe;
  metrics.wfPctPositive = wf.pctPositive;
  metrics.wfWorstMonth = wf.worstWindowRet;
  metrics.wfMaxDD = wf.pooledMaxDD;
  // WF OOS equity curve (timestamps spread across the OOS span)
  if (wf.pooledRet.length > 10 && wf.windows.length) {
    const eq = new Float64Array(wf.pooledRet.length);
    let acc = 1;
    for (let i = 0; i < wf.pooledRet.length; i++) { acc *= 1 + wf.pooledRet[i]; eq[i] = acc; }
    const t0w = wf.windows[0].testStartTs, t1w = wf.windows[wf.windows.length - 1].testEndTs;
    const ts = Array.from({ length: eq.length }, (_, i) => t0w + ((t1w - t0w) * i) / Math.max(1, eq.length - 1));
    curves.wf = downsampleCurve(ts, eq, 0, eq.length - 1, 240);
  }
  const s3Fail =
    wf.windows.length < 12 ? `only ${wf.windows.length} WF windows`
    : wf.pooledSharpe < floors.wfMinMeanSharpe ? `OOS pooled sharpe ${wf.pooledSharpe.toFixed(2)} < ${floors.wfMinMeanSharpe}`
    : wf.pctPositive < floors.wfMinPctPositive ? `${(wf.pctPositive * 100).toFixed(0)}% positive months < ${floors.wfMinPctPositive * 100}%`
    : wf.worstWindowRet < floors.wfWorstMonth ? `worst month ${(wf.worstWindowRet * 100).toFixed(1)}% < ${floors.wfWorstMonth * 100}%`
    : wf.pooledMaxDD < floors.wfMaxDD ? `OOS maxDD ${(wf.pooledMaxDD * 100).toFixed(0)}%`
    : null;
  if (s3Fail) {
    // backfill full-period stats + curve so the tournament ranks the fallen on real numbers
    const fb = wf.windows.length >= 4 ? medianParams(doc, wf) : fit.params;
    const fullQ = runBacktest(doc, primary, fb, opts, { startI: 1, endI: devEndI });
    metrics.fullSharpe = fullQ.metrics.sharpe;
    metrics.fullSortino = fullQ.metrics.sortino;
    metrics.fullMaxDD = fullQ.metrics.maxDD;
    metrics.fullCagr = fullQ.metrics.cagr;
    metrics.winRate = fullQ.metrics.winRate;
    metrics.fullTrades = fullQ.metrics.trades;
    metrics.exposure = fullQ.metrics.exposure;
    curves.full = downsampleCurve(primary.t, fullQ.equity, 1, devEndI, 300);
    return fail("S3-walkforward", s3Fail, started, summarizeWf(wf));
  }
  stages.push({ stage: "S3-walkforward", passed: true, durationMs: Date.now() - started, detail: summarizeWf(wf) });
  g.log?.(`S3 pass oosSharpe=${wf.pooledSharpe.toFixed(2)} pos=${(wf.pctPositive * 100).toFixed(0)}%`);

  // ---- S4 cross-symbol generalization + DEPLOYED-PORTFOLIO floors ----------
  // The strategy is paper-traded equal-weight across the universe, so the
  // binding consistency/Sharpe floors apply to that portfolio (all returns OOS
  // from re-tuned walk-forwards). Diversification earns score honestly here.
  started = t0();
  let positive = 1; // primary already positive by S3
  const perSymbol: Record<string, number> = { [primary.symbol]: wf.pooledSharpe };
  const portStreams: { t: Float64Array; ret: Float64Array }[] = [{ t: wf.pooledT, ret: wf.pooledRet }];
  for (const other of g.others) {
    const oOpts = optsFor(other.symbol, other.tf);
    const samePane = other.tf === primary.tf;
    // Each per-symbol WF also selects cross-symbol-robust params: tune `other`
    // against the PRIMARY + one same-tf peer (excluding `other` itself), so a
    // per-symbol WF can't converge to an `other`-only overfit. Cross-tf panes get
    // an empty subset (different ppy/window scaling) => legacy single-symbol tune.
    const oCo: CoSymbol[] = samePane
      ? [{ bars: primary, opts }, ...sameTfOthers.filter((b) => b.symbol !== other.symbol).slice(0, 1).map((b) => ({ bars: b, opts: optsFor(b.symbol, b.tf) }))]
      : [];
    const owf = runWf(other, oOpts, { trainMonths: 12, stepMonths: samePane ? 1 : 2, tuneTrials: (samePane && oCo.length) ? 16 : 25, endTs: g.sealTs }, oCo);
    perSymbol[`${other.symbol}@${other.tf}`] = owf.pooledSharpe;
    if (owf.pooledSharpe > 0 && owf.pctPositive >= 0.5) positive++;
    if (samePane) portStreams.push({ t: owf.pooledT, ret: owf.pooledRet });
  }
  metrics.crossSymbolPositive = positive;
  if (positive < floors.crossSymbolMinPositive) return fail("S4-cross-symbol", `WF-positive on ${positive}/${g.others.length + 1} symbols < ${floors.crossSymbolMinPositive}`, started, perSymbol);

  const port = mergePortfolio(portStreams);
  const ps = seriesStats(port.ret, port.t, opts.ppy);
  metrics.portOosSharpe = ps.sharpe;
  metrics.portPctPositive = ps.pctPositive;
  metrics.portMaxDD = ps.maxDD;
  curves.port = downsampleCurve(port.t, ps.equity, 0, port.t.length - 1, 240);
  // carry the raw deployed-portfolio OOS stream so S4-portfolio/S5+ failures still
  // expose it to the book-marginal gate (a weak-but-uncorrelated sleeve is a valid
  // book candidate even though it fails the standalone hurdle). Array<-Float64.
  portCarry = { t: Array.from(port.t, Number), ret: Array.from(port.ret, Number) };
  if (ps.sharpe < floors.portMinSharpe) return fail("S4-portfolio", `portfolio OOS sharpe ${ps.sharpe.toFixed(2)} < ${floors.portMinSharpe}`, started, { ...perSymbol, portfolio: ps.sharpe });
  if (ps.pctPositive < floors.portMinPctPositive) return fail("S4-portfolio", `portfolio ${(ps.pctPositive * 100).toFixed(0)}% positive months < ${floors.portMinPctPositive * 100}%`, started, { ...perSymbol, portfolio: ps.sharpe, pctPositive: ps.pctPositive });
  if (ps.worstMonth < floors.portWorstMonth) return fail("S4-portfolio", `portfolio worst month ${(ps.worstMonth * 100).toFixed(1)}% < ${floors.portWorstMonth * 100}%`, started, { ...perSymbol, portfolio: ps.sharpe, worstMonth: ps.worstMonth });
  stages.push({ stage: "S4-cross-symbol", passed: true, durationMs: Date.now() - started, detail: { ...perSymbol, portfolioSharpe: ps.sharpe, portfolioPctPositive: ps.pctPositive, portfolioMaxDD: ps.maxDD } });
  g.log?.(`S4 pass positive=${positive} portfolio=${ps.sharpe.toFixed(2)}`);

  // ---- S5 statistics (on full pre-seal run with WF-median params) ----------
  started = t0();
  const finalParams = medianParams(doc, wf);
  const full = runBacktest(doc, primary, finalParams, opts, { startI: 1, endI: devEndI });
  metrics.fullSharpe = full.metrics.sharpe;
  metrics.fullSortino = full.metrics.sortino;
  metrics.fullMaxDD = full.metrics.maxDD;
  metrics.fullCagr = full.metrics.cagr;
  metrics.winRate = full.metrics.winRate;
  metrics.fullTrades = full.metrics.trades;
  metrics.exposure = full.metrics.exposure;
  curves.full = downsampleCurve(primary.t, full.equity, 1, devEndI, 300);
  const d = dsr(full.ret, 2, devEndI, Math.max(g.nTrialsTotal, 10), opts.ppy);
  metrics.dsr = d;
  if (d < floors.minDSR) return fail("S5-stats", `DSR ${d.toFixed(3)} < ${floors.minDSR} (deflated for ${g.nTrialsTotal} trials)`, started, { dsr: d });
  const perm = permutationTest(doc, sliceBars(primary, 0, devEndI), finalParams, opts, full.metrics.sharpe, 120);
  metrics.permutationP = perm.p;
  if (perm.p > floors.maxPermutationP) return fail("S5-stats", `permutation p=${perm.p.toFixed(3)} > ${floors.maxPermutationP}`, started, perm);
  const boot = bootstrapSharpeCI(full.ret, 2, devEndI, opts.ppy);
  metrics.bootstrapP5 = boot.p5;
  if (boot.lo <= 0) return fail("S5-stats", `bootstrap 95% CI includes zero [${boot.lo.toFixed(2)}, ${boot.hi.toFixed(2)}]`, started, boot);
  stages.push({ stage: "S5-stats", passed: true, durationMs: Date.now() - started, detail: { dsr: d, permP: perm.p, bootstrap: boot } });
  g.log?.(`S5 pass dsr=${d.toFixed(3)} p=${perm.p.toFixed(3)} ciLo=${boot.lo.toFixed(2)}`);

  // ---- S5b stress ----------------------------------------------------------
  started = t0();
  const stress = runStress(doc, primary, finalParams, opts, { slipMult: floors.stressSlipMultSurvive, crisisMaxDD: floors.stressCrisisMaxDD }, { startI: 1, endI: devEndI });
  if (!stress.slipSurvives) return fail("S5b-stress", `dies at ${floors.stressSlipMultSurvive}x slippage`, started, slimStress(stress));
  if (!stress.perturbSurvives) return fail("S5b-stress", `param perturbation ±15% mean sharpe ${stress.perturbedMeanSharpe.toFixed(2)} < 60% of base`, started, slimStress(stress));
  if (!stress.crisisSurvives) return fail("S5b-stress", `crisis window DD breach`, started, slimStress(stress));
  stages.push({ stage: "S5b-stress", passed: true, durationMs: Date.now() - started, detail: slimStress(stress) });

  // ---- S5c BINDING RIGOR (CALIBRATION PASS) — PBO + regime are REAL gates -----
  // These were shadow-logged in Waves 1-3; Daniel chose to BIND them. They run
  // independently of the shadow block (which may be disabled) and FAIL the
  // candidate when breached. Results are stashed in `metrics` so the shadow block
  // below reuses them instead of recomputing.
  const bind = g.binding;
  // (2) PBO via CSCV over the tuner's REAL configuration set on the train slice
  // (where overfitting is decided), evaluated across the dev range. Falls back to
  // a labelled single-strategy proxy if the config set is degenerate.
  if (bind?.pbo?.bind) {
    started = t0();
    const trainEndForPbo = Math.floor(devEndI * 0.7);
    const tuned = tuneWithConfigs(doc, primary, opts, { startI: 1, endI: trainEndForPbo }, adaptiveTrials(doc, 50), 11);
    const realConfigs = dedupeConfigs(tuned.configs.map((c) => c.params));
    const nBlocks = bind.pbo.blocks ?? 10;
    const pbo = realConfigs.length >= 4
      ? computePbo(doc, primary, opts, realConfigs, { startI: 1, endI: devEndI }, { nBlocks, proxy: false })
      : computePbo(doc, primary, opts, proxyConfigGrid(doc, finalParams), { startI: 1, endI: devEndI }, { nBlocks, proxy: true });
    metrics.pbo = pbo.pbo;
    metrics.pboProxy = pbo.proxy;
    if (pbo.pbo >= bind.pbo.max) return fail("S5c-pbo", `PBO ${pbo.pbo.toFixed(2)}${pbo.proxy ? "(proxy)" : ""} >= ${bind.pbo.max} (backtest-overfitting)`, started, { pbo: pbo.pbo, proxy: pbo.proxy, nSplits: pbo.nSplits, nConfigs: pbo.nConfigs });
    stages.push({ stage: "S5c-pbo", passed: true, durationMs: Date.now() - started, detail: { pbo: pbo.pbo, proxy: pbo.proxy } });
    g.log?.(`S5c-pbo pass pbo=${pbo.pbo.toFixed(2)}${pbo.proxy ? "(proxy)" : ""} < ${bind.pbo.max}`);
  }
  // (3) Regime robustness on the deployed-portfolio OOS returns: reject if any
  // well-populated regime is broken (Sharpe < minSharpe) or positive PnL is
  // concentrated in one regime (> 0.8). Labels come from PRIMARY price/vol only.
  if (bind?.regime?.bind) {
    started = t0();
    const regimeLabels = labelsForTimestamps(primary, port.t);
    const rb = regimeBreakdown(port.ret, regimeLabels, opts.ppy, bind.regime.minObs);
    metrics.regimeSharpes = rb.sharpeByName;
    metrics.regimeMinSharpe = Number.isFinite(rb.minWellPopulatedSharpe) ? rb.minWellPopulatedSharpe : undefined;
    metrics.pnlConcentration = rb.pnlConcentration;
    if (Number.isFinite(rb.minWellPopulatedSharpe) && rb.minWellPopulatedSharpe < bind.regime.minSharpe) {
      return fail("S5c-regime", `regime "${worstRegimeName(rb)}" Sharpe ${rb.minWellPopulatedSharpe.toFixed(2)} < ${bind.regime.minSharpe}`, started, { sharpeByName: rb.sharpeByName });
    }
    if (rb.pnlConcentration) {
      return fail("S5c-regime", `PnL concentrated in ${rb.dominant?.name} (${((rb.dominant?.share ?? 0) * 100).toFixed(0)}% > ${(bind.regime.maxPnlConcentration * 100).toFixed(0)}%)`, started, { dominant: rb.dominant, sharpeByName: rb.sharpeByName });
    }
    stages.push({ stage: "S5c-regime", passed: true, durationMs: Date.now() - started, detail: { sharpeByName: rb.sharpeByName, minSharpe: rb.minWellPopulatedSharpe } });
    g.log?.(`S5c-regime pass minSharpe=${metrics.regimeMinSharpe?.toFixed(2) ?? "n/a"} conc=${rb.pnlConcentration ? "Y" : "N"}`);
  }

  const portfolioOos = { t: port.t, ret: port.ret };
  runShadowRigor(g, doc, primary, opts, metrics, finalParams, port, devEndI);

  // composite is keyed to the DEPLOYED portfolio; sealed (also portfolio) adds 0.3 later
  metrics.composite = 0.5 * (metrics.portOosSharpe ?? 0) + 0.2 * (metrics.fullSharpe ?? 0);
  applyRiskTilt(metrics); // risk-managed ranking tilt — AFTER all pass/fail; no-op unless enabled
  attachMonteCarlo(metrics, portfolioOos.ret, opts.ppy); // non-binding MC distribution (no-op unless enabled)
  return { passed: true, stages, metrics, bestParams: finalParams, curves, portfolioOos };
}
