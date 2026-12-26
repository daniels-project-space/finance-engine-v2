import { adaptiveTrials, tuneWithConfigs } from "../tune";
import { walkForwardPurged } from "../walkforward";
import { computePbo, paramStability, suggestEmbargo } from "../rigor";
import { computeCapacity } from "../capacity";
import { regimeBreakdown } from "../regime";
import { informationCoefficient, forwardReturns } from "../ic";
import { buildSignalMatrix, usedSignals, hasData } from "../signals";
import type { Bars, StrategyDoc } from "../types";
import type { GauntletInputs, GauntletReport } from "./types";
import { maxIndicatorLookback } from "./lookback";
import { optsFor } from "./stats";
import { sliceBars, fmtUsd } from "./helpers";
import { dedupeConfigs, proxyConfigGrid, labelsForTimestamps } from "./pbo-regime";

export function runShadowRigor(
  g: GauntletInputs,
  doc: StrategyDoc,
  primary: Bars,
  opts: ReturnType<typeof optsFor>,
  metrics: GauntletReport["metrics"],
  finalParams: Record<string, number>,
  port: { t: number[]; ret: number[] },
  devEndI: number,
): void {
  // ---- SHADOW-RIGOR (Features 1/2/4) — COMPUTED, NEVER BINDING ------------
  // Runs only on candidates that survived the real gauntlet, on the deployed
  // portfolio / final deployment params. Emits a log line + would-fail flags;
  // does NOT change any pass/fail decision or the composite score. Expose the
  // deployed-portfolio OOS stream so process.ts can run batch-level Reality
  // Check (Feature 3) across the cycle's S4+ survivors.
  const portfolioOos = { t: port.t, ret: port.ret };
  const sr = g.shadowRigor;
  if (sr && sr.enabled !== false) {
    try {
      const wouldFail: string[] = [];
      // Feature 1: PBO via CSCV over the tuner's real configuration set, on the
      // train slice (where overfitting is decided). Falls back to a labelled
      // single-strategy proxy if the config set is degenerate.
      // Reuse the binding-gate PBO when present (avoids an expensive recompute);
      // otherwise compute it here for the shadow would-fail flag.
      let pboProxyForLog = metrics.pboProxy ?? false;
      if (metrics.pbo === undefined) {
        const trainEndForPbo = Math.floor(devEndI * 0.7);
        const tuned = tuneWithConfigs(doc, primary, opts, { startI: 1, endI: trainEndForPbo }, adaptiveTrials(doc, 50), 11);
        const realConfigs = dedupeConfigs(tuned.configs.map((c) => c.params));
        const pbo = realConfigs.length >= 4
          ? computePbo(doc, primary, opts, realConfigs, { startI: 1, endI: devEndI }, { nBlocks: sr.pboBlocks ?? 10, proxy: false })
          : computePbo(doc, primary, opts, proxyConfigGrid(doc, finalParams), { startI: 1, endI: devEndI }, { nBlocks: sr.pboBlocks ?? 10, proxy: true });
        metrics.pbo = pbo.pbo;
        metrics.pboProxy = pbo.proxy;
        pboProxyForLog = pbo.proxy;
      }
      if ((metrics.pbo ?? 0) >= (sr.pboWarnAt ?? 0.5)) wouldFail.push(`PBO ${(metrics.pbo ?? 0).toFixed(2)} >= ${(sr.pboWarnAt ?? 0.5)}`);

      // Feature 1b: purged+embargoed WF Sharpe (leakage-cleaned re-estimate)
      const lookback = maxIndicatorLookback(doc, finalParams);
      const embargo = suggestEmbargo(devEndI, lookback);
      const wfp = walkForwardPurged(doc, primary, opts, { trainMonths: 12, stepMonths: 1, tuneTrials: 40, endTs: g.sealTs, purgeWindow: lookback, embargo });
      metrics.wfPurgedSharpe = wfp.pooledSharpe;

      // Feature 2: parameter stability / plateau around the deployment params
      const stab = paramStability(doc, primary, opts, finalParams, { startI: 1, endI: devEndI });
      metrics.paramStability = stab.stability;
      if (stab.stability < (sr.stabilityWarnAt ?? 0.4)) wouldFail.push(`stability ${stab.stability.toFixed(2)} < ${(sr.stabilityWarnAt ?? 0.4)}`);

      // Feature 4: regime-conditional robustness on the deployed portfolio OOS
      // returns. Classify regimes from the PRIMARY closes restricted to the
      // portfolio timestamps (price+vol only).
      // Reuse binding-gate regime metrics when present; else compute for the flag.
      if (metrics.regimeSharpes === undefined) {
        const regimeLabels = labelsForTimestamps(primary, port.t);
        const rb = regimeBreakdown(port.ret, regimeLabels, opts.ppy, sr.regimeMinObs ?? 30);
        metrics.regimeSharpes = rb.sharpeByName;
        metrics.regimeMinSharpe = Number.isFinite(rb.minWellPopulatedSharpe) ? rb.minWellPopulatedSharpe : undefined;
        metrics.pnlConcentration = rb.pnlConcentration;
      }
      const regimeWarnAt = sr.regimeMinSharpeWarnAt ?? 0;
      if (metrics.regimeMinSharpe !== undefined && metrics.regimeMinSharpe < regimeWarnAt) wouldFail.push(`regime minSharpe ${metrics.regimeMinSharpe.toFixed(2)} < ${regimeWarnAt}`);
      if (metrics.pnlConcentration) wouldFail.push(`PnL regime-concentrated`);

      // WAVE-2 Feature B: capacity & sqrt-impact on the PRIMARY symbol with the
      // deployment params, over the pre-seal dev range. Shadow/log only.
      const capCfg = sr.capacity;
      let capLog = "";
      if (capCfg && capCfg.enabled !== false) {
        const cap = computeCapacity(doc, primary, finalParams, opts, { startI: 1, endI: devEndI }, {
          k: capCfg.k, capFloorFrac: capCfg.capFloorFrac, capFloorAbs: capCfg.capFloorAbs,
          refAumUsd: capCfg.refAumUsd, advWindow: capCfg.advWindow,
        });
        metrics.capacityUsd = cap.capacityUsd;
        metrics.impactAdjustedSharpe = cap.impactAdjustedSharpe;
        metrics.capFrictionlessSharpe = cap.frictionlessSharpe;
        capLog = ` | shadow-capacity: capUsd=${fmtUsd(cap.capacityUsd)} impAdjSharpe=${cap.impactAdjustedSharpe.toFixed(2)} frictionless=${cap.frictionlessSharpe.toFixed(2)}${cap.note ? ` (${cap.note})` : ""}`;
      }

      // WAVE-3a Feature 2: shadow signal-IC. Score the IC-IR of the signals THIS
      // candidate actually uses, over forward returns on the pre-seal dev range of
      // the primary symbol. signalIC = mean |IC-IR| of those signals (a "do the
      // inputs predict?" proxy). Skips all-zero/unavailable inputs (no fabrication).
      let icLog = "";
      try {
        const icBars = sliceBars(primary, 0, devEndI);
        const horizon = primary.tf === "1d" ? 5 : primary.tf === "4h" ? 6 : 24; // ~1 day / ~1 day / ~1 day ahead
        const used = usedSignals([doc.longEntry, doc.longExit, doc.shortEntry, doc.shortExit]);
        if (used.length) {
          const matrix = buildSignalMatrix(icBars, used);
          const fwd = forwardReturns(icBars.c, horizon);
          const byName: Record<string, number> = {};
          let sumAbsIR = 0, k = 0;
          for (const sgnl of matrix) {
            if (!hasData(sgnl.values)) continue; // input unavailable on this series — skip honestly
            const ic = informationCoefficient(sgnl.values, fwd, horizon);
            byName[sgnl.name] = Number(ic.icIR.toFixed(3));
            sumAbsIR += Math.abs(ic.icIR); k++;
          }
          if (k > 0) {
            metrics.signalIC = sumAbsIR / k;
            metrics.signalICByName = byName;
            metrics.signalICHorizon = horizon;
            icLog = ` | shadow-ic: meanICIR=${metrics.signalIC.toFixed(2)} h=${horizon} signals=[${Object.entries(byName).map(([n, v]) => `${n}:${v}`).join(" ")}]`;
          }
        }
      } catch (e) { icLog = ` | shadow-ic: ERROR ${e instanceof Error ? e.message.slice(0, 60) : e}`; }

      metrics.shadowWouldFail = wouldFail;
      g.log?.(`shadow-rigor: PBO=${metrics.pbo?.toFixed(2)}${pboProxyForLog ? "(proxy)" : ""} stability=${metrics.paramStability?.toFixed(2)} wfPurged=${metrics.wfPurgedSharpe?.toFixed(2)} regimeMinSharpe=${metrics.regimeMinSharpe?.toFixed(2) ?? "n/a"} conc=${metrics.pnlConcentration ? "Y" : "N"} wouldFail=[${wouldFail.join(" | ")}]${capLog}${icLog}`);
    } catch (e) {
      g.log?.(`shadow-rigor: ERROR ${e instanceof Error ? e.message : e}`);
    }
  }
}
