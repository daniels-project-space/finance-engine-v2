
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import type { AppConfig } from "../../../lib/appConfig";
import { loadBars, attachOnchain } from "../../../lib/data";
import { runGauntletXSection } from "../../../engine/gauntlet";
import { alignUniverse, type XSectionDoc, type XAligned } from "../../../engine/xsection";
import { PPY, type Bars } from "../../../engine/types";
import type { Log } from "../types";
import type { ProcessResult } from "./types";
import { bookGatePromote } from "../book/gate";

// ====================================================================
// CROSS-SECTIONAL candidate processing (adapted gauntlet + same downstream).
// ====================================================================
export async function processXSectionCandidate(
  cx: ConvexHttpClient,
  candidateId: Id<"candidates">,
  cand: { name: string; hypothesis: string; source: string; hash: string; familyHash: string },
  doc: XSectionDoc,
  cfg: AppConfig,
  sealTs: number,
  log: Log,
): Promise<ProcessResult> {
  await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "gauntlet" });
  const tf = doc.tf ?? "4h";
  const ppy = PPY[tf] ?? 2190;

  // build the aligned universe over the candidate's tf (dev grid = all bars; the
  // gauntlet splits pre/post seal internally). Restrict to symbols with history.
  const barsList: { symbol: string; bars: Bars }[] = [];
  for (const sym of cfg.universe) {
    const b = await loadBars(sym, tf);
    if (b && b.t.length > ppy * 1.7) barsList.push({ symbol: sym, bars: b });
  }
  if (barsList.length < 6) {
    await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "failed", failedStage: "S0-static", failedReason: `only ${barsList.length} universe symbols with data` });
    return { passed: false, stage: "S0-static" };
  }
  const aligned: XAligned = alignUniverse(barsList);
  // sealed-window aligned universe (bars >= sealTs) for the holdout
  const sealedBarsList = barsList.map(({ symbol, bars }) => {
    const idx = bars.t.findIndex((t) => t >= sealTs);
    if (idx < 0) return null;
    const sl = (a: number[]) => a.slice(idx);
    const sealed: Bars = { symbol, tf: bars.tf, t: sl(bars.t), o: sl(bars.o), h: sl(bars.h), l: sl(bars.l), c: sl(bars.c), v: sl(bars.v), fundingT: bars.fundingT?.filter((t) => t >= sealTs), fundingR: bars.fundingT ? bars.fundingR?.filter((_, i) => (bars.fundingT as number[])[i] >= sealTs) : undefined };
    return { symbol, bars: sealed };
  }).filter((x): x is { symbol: string; bars: Bars } => x !== null);
  const alignedSealed = sealedBarsList.length >= 6 ? alignUniverse(sealedBarsList) : undefined;

  const nTrials = await cx.query(api.candidates.familySeenCount, { familyHash: cand.familyHash });
  await cx.mutation(api.pipeline.bumpCounter, { key: "trials_total", by: 1 });

  const report = runGauntletXSection({ doc, aligned, alignedSealed, sealTs, floors: cfg.floors, nTrialsTotal: Math.max(nTrials, 40), log });

  for (const s of report.stages) {
    await cx.mutation(api.pipeline.addGateReport, { candidateId, stage: s.stage, passed: s.passed, reason: s.reason, report: JSON.stringify(s.detail ?? {}).slice(0, 20_000), durationMs: s.durationMs });
  }
  const curvesJson = JSON.stringify(report.curves ?? {});

  if (!report.passed) {
    const partial = report.metrics.wfPooledSharpe !== undefined ? 0.5 * report.metrics.wfPooledSharpe : undefined;
    // BOOK-GATE: a cross-sectional sleeve that failed standalone S5x-DSR is exactly
    // the diversifier we want — route it through the same book-marginal gate.
    if (cfg.book.marginalGate && report.failedStage === "S5x-stats" && (report.failedReason ?? "").startsWith("DSR") && report.portfolioOos && report.portfolioOos.ret.length >= 100) {
      try {
        const admitted = await bookGatePromote(cx, cand, candidateId, report, cfg, ppy, log);
        if (admitted) return { passed: true, composite: report.metrics.portOosSharpe };
      } catch (e) { log(`xsection book-gate skipped: ${e instanceof Error ? e.message.slice(0, 100) : e}`); }
    }
    await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "failed", failedStage: report.failedStage, failedReason: report.failedReason, metrics: JSON.stringify(report.metrics), curves: curvesJson, composite: partial });
    await cx.mutation(api.pipeline.addLesson, { source: cand.source, candidateId, stage: report.failedStage, text: `XSECTION FAILED ${report.failedStage}: "${cand.name}" — ${report.failedReason}` });
    log(`XSECTION FAILED at ${report.failedStage}: ${report.failedReason}`);
    return { passed: false, stage: report.failedStage };
  }

  // PASSED the adapted gauntlet (incl its own sealed) -> paper incubation
  await cx.mutation(api.paper.ensureAccount, { candidateId, startEquity: cfg.paperStartEquity });
  await cx.mutation(api.candidates.updateStage, {
    id: candidateId, stage: "incubating",
    metrics: JSON.stringify(report.metrics), bestParams: JSON.stringify(report.bestParams ?? {}),
    curves: curvesJson, composite: report.metrics.composite ?? report.metrics.portOosSharpe, incubationStartedAt: Date.now(),
  });
  await cx.mutation(api.pipeline.addLesson, { source: cand.source, candidateId, text: `XSECTION PASSED: "${cand.name}" cross-sectional sleeve (OOS Sharpe ${(report.metrics.portOosSharpe ?? 0).toFixed(2)}, dsr ${(report.metrics.dsr ?? 0).toFixed(2)}) -> 30-day paper incubation. ${cand.hypothesis.slice(0, 100)}` });
  log(`XSECTION PASSED -> incubating (OOS Sharpe ${(report.metrics.portOosSharpe ?? 0).toFixed(2)})`);
  return { passed: true, composite: report.metrics.composite };
}
