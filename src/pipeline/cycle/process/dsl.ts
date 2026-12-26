
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { todayKey, type AppConfig } from "../../../lib/appConfig";
import { loadBars, attachOnchain } from "../../../lib/data";
import { artifactKey, putJsonGz } from "../../../lib/storage";
import { evaluateSealed, runGauntlet, setRiskObjective, setMonteCarlo } from "../../../engine/gauntlet";
import { isCombination, type CombinationDoc } from "../../../engine/combination";
import { isXSection, type XSectionDoc } from "../../../engine/xsection";
import { isIvSleeve, type IvSleeveDoc } from "../../../engine/ivsleeve";
import { isOcSleeve, type OcSleeveDoc } from "../../../engine/onchainsleeve";
import { isTrendBeta, type TrendBetaDoc } from "../../../engine/trendbeta";
import { setBayesTuning } from "../../../engine/tune";
import { PPY, type Bars, type StrategyDoc } from "../../../engine/types";
import type { Log } from "../types";
import { getAppConfig } from "../config";
import { bookGatePromote } from "../book/gate";
import { processXSectionCandidate } from "./xsection";
import { processIvCandidate } from "./iv";
import { processOcCandidate } from "./onchain";
import { processTrendCandidate } from "./trend";
import { processCombinationCandidate } from "./combination";
import type { ProcessOpts, ProcessResult, ShadowOosCollector } from "./types";
import { makeFinalizeLedger } from "./ledger";
import { loadDslGauntletBars } from "./load-bars";

export type { ProcessOpts, ProcessResult, ShadowOosCollector };

export async function processCandidate(cx: ConvexHttpClient, candidateIdRaw: string, log: Log, popts: ProcessOpts = {}): Promise<ProcessResult> {
  const candidateId = candidateIdRaw as Id<"candidates">;
  const cand = await cx.query(api.candidates.get, { id: candidateId });
  if (!cand) throw new Error("candidate not found");
  const cfg = await getAppConfig(cx);
  const rawDoc = JSON.parse(cand.dsl) as StrategyDoc | XSectionDoc | IvSleeveDoc | OcSleeveDoc | TrendBetaDoc | CombinationDoc;
  const sealTs = Date.parse(cfg.sealDate);
  // CAPABILITY #4 — RISK-MANAGED GENERATION OBJECTIVE (flag-gated, reversible).
  // Arm the bounded drawdown tilt applied to metrics.composite at the END of every
  // runGauntlet* (after all pass/fail decisions). Runs for ALL candidate kinds
  // (dsl/xsection/iv/oc/trend/combination) before routing. No-op unless enabled —
  // composite is byte-identical to before when riskObjective.enabled !== true. The
  // gauntlet pass/fail math is NOT touched; this only re-ranks the survivors.
  setRiskObjective(cfg.riskObjective);
  setMonteCarlo(cfg.montecarlo); // non-binding Monte-Carlo diagnostic (no-op unless enabled)

  // CROSS-SECTIONAL routing: an xsection sleeve takes the adapted gauntlet path
  // (S4 cross-symbol skipped; honesty tests on the single universe-wide stream).
  if (isXSection(rawDoc)) {
    return processXSectionCandidate(cx, candidateId, cand, rawDoc, cfg, sealTs, log);
  }
  // IV-TIMING routing: a single-coin options-IV perp-timing sleeve -> IV gauntlet.
  if (isIvSleeve(rawDoc)) {
    return processIvCandidate(cx, candidateId, cand, rawDoc, cfg, sealTs, log);
  }
  // ON-CHAIN routing: a single-coin on-chain valuation-timing sleeve -> Oc gauntlet.
  if (isOcSleeve(rawDoc)) {
    return processOcCandidate(cx, candidateId, cand, rawDoc, cfg, sealTs, log);
  }
  // TREND-BETA routing: a single-coin risk-managed-beta sleeve -> trend gauntlet.
  if (isTrendBeta(rawDoc)) {
    return processTrendCandidate(cx, candidateId, cand, rawDoc, cfg, sealTs, log);
  }
  // COMBINATION routing: a multi-block portfolio/overlay -> combination gauntlet,
  // which judges the COMBINED OOS stream as one unit (same floors/DSR/bootstrap).
  if (isCombination(rawDoc)) {
    return processCombinationCandidate(cx, candidateId, cand, rawDoc, cfg, sealTs, log);
  }
  const doc = rawDoc as StrategyDoc;

  // WAVE-3b: select the tuner for this process. DEFAULT FALSE => legacy adaptive
  // random-search + hill-climb (unchanged). When `bayesTuning` is on, tune() and
  // tuneWithConfigs() delegate to the TPE Bayesian optimizer (same interface).
  setBayesTuning(cfg.tuning.bayesTuning, cfg.tuning.bayes);

  const finalizeLedger = makeFinalizeLedger(cx, candidateId, cand, log);

  await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "gauntlet" });

  if (await cx.query(api.pipeline.isPenalized, { familyHash: cand.familyHash })) {
    await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "failed", failedStage: "S1-penalty", failedReason: "family in penalty box" });
    await finalizeLedger("S1-penalty");
    return { passed: false, stage: "S1-penalty" };
  }

  const { ppy, primary, others } = await loadDslGauntletBars(doc, cfg, log);

  // DSR TRIAL-SCOPE FIX (2026-06-23): the Deflated-Sharpe N must be the number of
  // trials in the SAME selection process that produced THIS candidate — i.e. the
  // structurally-equivalent strategy variants explored within its family — NOT a
  // lifetime monotonic count of every unrelated strategy the engine has ever run.
  // The old all-time `trials_total` (~2000) inflated the deflation benchmark sr0
  // without bound, collapsing every candidate's DSR to ~0 regardless of merit, so
  // the S5 gate had become a wall no strategy could pass (Bailey & Lopez de Prado
  // define N as the breadth of the search that selected the candidate). We scope N
  // to the candidate's structural family (fingerprints sharing familyHash) and
  // floor it at the per-strategy parameter-search breadth (~tuneTrials) so even a
  // first-of-family is still honestly deflated for its own optimization. minDSR
  // (0.95) and every other floor are UNCHANGED — this corrects N, not the bar.
  const DSR_MIN_FAMILY_TRIALS = 40; // grounds singleton families in their own WF tuning breadth (tuneTrials 25-40)
  const familyTrials = await cx.query(api.candidates.familySeenCount, { familyHash: cand.familyHash });
  const nTrials = Math.max(familyTrials, DSR_MIN_FAMILY_TRIALS);
  // keep the lifetime counter as telemetry only (read by monitor/analytics); it no
  // longer feeds DSR deflation.
  await cx.mutation(api.pipeline.bumpCounter, { key: "trials_total", by: 1 });

  const report = runGauntlet({
    doc, primary, others, sealTs, floors: cfg.floors, nTrialsTotal: Math.max(nTrials, 10), log,
    // CALIBRATION PASS: binding gates that CHANGE pass/fail (Daniel-approved).
    binding: {
      purgedWf: cfg.walkforward.purged,
      pbo: { bind: cfg.shadowRigor.pbo.bind, max: cfg.shadowRigor.pbo.max, blocks: cfg.shadowRigor.pboBlocks },
      regime: {
        bind: cfg.shadowRigor.regime.bind,
        minObs: cfg.shadowRigor.regime.minObs,
        minSharpe: cfg.shadowRigor.regime.minSharpe,
        maxPnlConcentration: cfg.shadowRigor.regime.maxPnlConcentration,
      },
    },
    shadowRigor: cfg.shadowRigor.compute ? {
      enabled: true,
      pboBlocks: cfg.shadowRigor.pboBlocks,
      pboWarnAt: cfg.shadowRigor.pboWarnAt,
      stabilityWarnAt: cfg.shadowRigor.stabilityWarnAt,
      regimeMinObs: cfg.shadowRigor.regimeMinObs,
      regimeMinSharpeWarnAt: cfg.shadowRigor.regimeMinSharpeWarnAt,
      // WAVE-2 Feature B: capacity/impact (shadow), only if enabled in config
      capacity: cfg.capacity.enabled ? {
        enabled: true,
        k: cfg.capacity.k,
        capFloorFrac: cfg.capacity.capFloorFrac,
        capFloorAbs: cfg.capacity.capFloorAbs,
        refAumUsd: cfg.capacity.refAumUsd,
        advWindow: cfg.capacity.advWindow,
      } : { enabled: false },
    } : { enabled: false },
  });

  // Batch-level Reality Check (Feature 3) + diversification book (Feature A):
  // any S4+ survivor contributes its deployed-portfolio OOS stream (with the
  // timestamp axis, for book correlation alignment) to the cycle's collector.
  if (popts.shadowCollector && report.portfolioOos && report.portfolioOos.ret.length >= 30) {
    popts.shadowCollector.push({ candidateId: candidateIdRaw, name: cand.name, t: report.portfolioOos.t, ret: report.portfolioOos.ret });
  }

  for (const s of report.stages) {
    await cx.mutation(api.pipeline.addGateReport, {
      candidateId, stage: s.stage, passed: s.passed, reason: s.reason,
      report: JSON.stringify(s.detail ?? {}).slice(0, 20_000), durationMs: s.durationMs,
    });
  }
  // strip the (heavy) OOS stream before persisting the artifact; metrics already
  // carry the scalar shadow-rigor numbers.
  await putJsonGz(artifactKey(cand.hash, "gauntlet"), { ...report, portfolioOos: undefined });
  const curvesJson = (extra?: object) => JSON.stringify({ ...(report.curves ?? {}), ...(extra ?? {}) });

  if (!report.passed) {
    // ---- BOOK-MARGINAL PROMOTION GATE (ready receiver) ----------------------
    // A candidate that FAILED the standalone S5-DSR hurdle is not necessarily
    // worthless: a genuinely-positive, low-correlation sleeve is a good BOOK
    // component (n uncorrelated sleeves ~ sqrt(n) book Sharpe). When marginalGate
    // is on, we evaluate exactly such a candidate against the persistent admitted
    // book: (A) relaxed-but-real per-sleeve significance, (B) marginal book
    // accretion + correlation cap, (C) the WHOLE book must clear the book-level
    // honesty bar. ONLY if (A)&(B)&(C) all pass do we admit + route to incubation.
    // No gauntlet floor is touched; sealed holdout + paper stay downstream. Today
    // this PROMOTES NOTHING (no diversified book clears level-C) — it is live and
    // ready for when uncorrelated sleeves arrive.
    if (
      cfg.book.marginalGate &&
      report.failedStage === "S5-stats" &&
      (report.failedReason ?? "").startsWith("DSR") &&
      report.portfolioOos && report.portfolioOos.ret.length >= 100
    ) {
      try {
        const admitted = await bookGatePromote(cx, cand, candidateId, report, cfg, ppy, log);
        if (admitted) {
          await finalizeLedger("incubating", report.metrics.portOosSharpe);
          return { passed: true, composite: report.metrics.portOosSharpe };
        }
      } catch (e) { log(`book-gate skipped: ${e instanceof Error ? e.message.slice(0, 100) : e}`); }
    }

    // partial composite so near-misses still rank in the tournament
    const wfScore = report.metrics.portOosSharpe ?? report.metrics.wfPooledSharpe;
    const partial = wfScore !== undefined
      ? 0.5 * wfScore + 0.2 * (report.metrics.fullSharpe ?? 0)
      : undefined;
    await cx.mutation(api.candidates.updateStage, {
      id: candidateId, stage: "failed",
      failedStage: report.failedStage, failedReason: report.failedReason,
      metrics: JSON.stringify(report.metrics), curves: curvesJson(), composite: partial,
    });
    await cx.mutation(api.pipeline.addLesson, {
      source: cand.source, candidateId, stage: report.failedStage,
      text: `FAILED ${report.failedStage}: "${cand.name}" (${cand.hypothesis.slice(0, 90)}) — ${report.failedReason}`,
    });
    const familySeen = await cx.query(api.candidates.familySeenCount, { familyHash: cand.familyHash });
    // GENERALIZER EXEMPTION: only penalize genuine dead-ends. A family that reached
    // S4-portfolio (got PAST the cross-symbol gate) or was WF-positive on >=2 perps
    // is a proven cross-sectional generalizer whose failure here is "portfolio Sharpe
    // a bit low", not "does not generalize" — those are exactly the genes the breeder
    // needs, so we keep them in the gene pool instead of boxing them. Dead-ends that
    // never clear S2/S3 (cross<2, never reached S4-portfolio) are still penalized.
    const reachedPortfolio = (report.failedStage ?? "") === "S4-portfolio"
      || ["S5-stats", "S5b-stress", "S6-sealed"].includes(report.failedStage ?? "");
    const generalizes = reachedPortfolio || (report.metrics.crossSymbolPositive ?? 0) >= 2;
    if (familySeen >= 4 && !generalizes) {
      await cx.mutation(api.pipeline.penalize, { familyHash: cand.familyHash, reason: `family failed ${familySeen}x`, days: 7 });
    }
    log(`FAILED at ${report.failedStage}: ${report.failedReason}`);
    await finalizeLedger(report.failedStage ?? "failed", partial);
    return { passed: false, stage: report.failedStage };
  }

  // S6 sealed holdout, one-shot per hash
  const claim = await cx.mutation(api.pipeline.claimHoldout, { hash: cand.hash, sealTs });
  if (!claim.allowed) {
    await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "failed", failedStage: "S6-sealed", failedReason: "seal already consumed for this hash" });
    await finalizeLedger("S6-sealed");
    return { passed: false, stage: "S6-sealed" };
  }
  const sameTf = [primary, ...others.filter((b) => b.tf === primary.tf)];
  const sealed = evaluateSealed(doc, sameTf, report.bestParams ?? {}, sealTs, cfg.floors);
  await cx.mutation(api.pipeline.recordHoldout, { hash: cand.hash, result: JSON.stringify({ ...sealed, curve: undefined }), passed: sealed.passed });
  await cx.mutation(api.pipeline.addGateReport, {
    candidateId, stage: "S6-sealed", passed: sealed.passed, reason: sealed.reason,
    report: JSON.stringify({ sharpe: sealed.sharpe, ret: sealed.ret, maxDD: sealed.maxDD, trades: sealed.trades }), durationMs: 0,
  });

  const rawComposite = 0.5 * (report.metrics.portOosSharpe ?? report.metrics.wfPooledSharpe ?? 0) + 0.3 * sealed.sharpe + 0.2 * (report.metrics.fullSharpe ?? 0);
  // SIMPLICITY BIAS (selection only — does NOT touch the gauntlet floors/pass-fail).
  // A gentle tie-breaker on the breeding/ranking composite: simpler survivors are
  // preferred to breed from, because simple = robust (Daniel's 2-rule mechanism beat
  // 40-node monsters). Penalty caps at ~8% for the most complex; ~0 for lean docs.
  const _cx = ((): number => {
    const cnt = (e: unknown): number => { if (!e || typeof e !== "object") return 0; let k = 1; const o = e as Record<string, unknown>; for (const f of ["a", "b", "src", "period"]) if (o[f]) k += cnt(o[f]); return k; };
    const d = JSON.parse(cand.dsl) as { longEntry?: unknown; longExit?: unknown; shortEntry?: unknown; shortExit?: unknown; params?: object };
    const nodes = cnt(d.longEntry) + cnt(d.longExit) + cnt(d.shortEntry) + cnt(d.shortExit);
    const nParams = d.params ? Object.keys(d.params).length : 0;
    return Math.min(0.08, Math.max(0, (nodes - 12) * 0.002 + (nParams - 3) * 0.01)); // lean (<=12 nodes, <=3 params) => ~0
  })();
  const composite = rawComposite * (1 - _cx);
  const metrics = { ...report.metrics, sealedSharpe: sealed.sharpe, sealedRet: sealed.ret, sealedMaxDD: sealed.maxDD, sealedCagr: sealed.cagr, sealedTrades: sealed.trades, composite, rawComposite, complexityPenalty: _cx };

  if (!sealed.passed) {
    await cx.mutation(api.candidates.updateStage, {
      id: candidateId, stage: "failed", failedStage: "S6-sealed", failedReason: sealed.reason,
      metrics: JSON.stringify(metrics), bestParams: JSON.stringify(report.bestParams ?? {}),
      curves: curvesJson({ sealed: sealed.curve }), composite,
    });
    await cx.mutation(api.pipeline.addLesson, {
      source: cand.source, candidateId, stage: "S6-sealed",
      text: `SEALED-FAIL: "${cand.name}" passed S0–S5b then failed the sealed holdout (${sealed.reason}). In-sample machinery is fitting noise in this family.`,
    });
    await cx.mutation(api.pipeline.penalize, { familyHash: cand.familyHash, reason: "sealed holdout fail", days: 14 });
    await finalizeLedger("S6-sealed", composite);
    return { passed: false, stage: "S6-sealed" };
  }

  await cx.mutation(api.paper.ensureAccount, { candidateId, startEquity: cfg.paperStartEquity });
  await cx.mutation(api.candidates.updateStage, {
    id: candidateId, stage: "incubating",
    metrics: JSON.stringify(metrics), bestParams: JSON.stringify(report.bestParams ?? {}),
    curves: curvesJson({ sealed: sealed.curve }),
    composite, incubationStartedAt: Date.now(),
  });
  await cx.mutation(api.pipeline.addLesson, {
    source: cand.source, candidateId,
    text: `PASSED full gauntlet + sealed holdout: "${cand.name}" (composite ${composite.toFixed(2)}, sealed portfolio sharpe ${sealed.sharpe.toFixed(2)}). Mechanism: ${cand.hypothesis.slice(0, 120)}`,
  });
  const { sendTelegram } = await import("../../../lib/telegram");
  const target = (report.metrics.portOosSharpe ?? 0) >= 1.5 && (sealed.cagr ?? 0) >= 0.3;
  await sendTelegram(
    `${target ? "🎯 *TARGET-CLASS STRATEGY*" : "🏆 *Gauntlet survivor*"} — finance-engine-v2\n` +
    `"${cand.name}" entered 30-day paper incubation\n` +
    `Portfolio OOS Sharpe: ${(report.metrics.portOosSharpe ?? 0).toFixed(2)} · Sealed Sharpe: ${sealed.sharpe.toFixed(2)} · Sealed CAGR: ${((sealed.cagr ?? 0) * 100).toFixed(0)}% · MaxDD: ${((report.metrics.portMaxDD ?? 0) * 100).toFixed(0)}%\n` +
    `${cand.hypothesis.slice(0, 160)}`,
  );
  log(`PASSED -> incubating, composite=${composite.toFixed(2)}`);
  await finalizeLedger("incubating", composite);
  return { passed: true, composite };
}
