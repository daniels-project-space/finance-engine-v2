
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import type { AppConfig } from "../../../lib/appConfig";
import { loadBars, attachOnchain } from "../../../lib/data";
import { runGauntletCombination } from "../../../engine/gauntlet";
import { type CombinationDoc } from "../../../engine/combination";
import { PPY, type Bars } from "../../../engine/types";
import type { Log } from "../types";
import type { ProcessResult } from "./types";
import { bookGatePromote } from "../book/gate";

// ====================================================================
// COMBINATION candidate processing (portfolio / overlay of chop-trend blocks). Loads
// 1d bars for each block coin, splits dev/sealed at the seal date, runs the combined
// gauntlet (the COMBINED OOS stream through the SAME floors + DSR/bootstrap math),
// and routes through the book/forward-paper gate on a DSR fail — exactly like the
// other sleeve families. The gauntlet/validation math is UNCHANGED.
// ====================================================================
export async function processCombinationCandidate(
  cx: ConvexHttpClient,
  candidateId: Id<"candidates">,
  cand: { name: string; hypothesis: string; source: string; hash: string; familyHash: string },
  doc: CombinationDoc,
  cfg: AppConfig,
  sealTs: number,
  log: Log,
): Promise<ProcessResult> {
  await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "gauntlet" });
  const ppy = 365;
  // load 1d bars per distinct block coin; split dev (pre-seal) / sealed (post-seal).
  const symbols = [...new Set(doc.blocks.map((b) => b.symbol))];
  const barsBySym = new Map<string, Bars>();
  const sealedBySym = new Map<string, Bars>();
  for (const sym of symbols) {
    const bars = await loadBars(sym, "1d");
    if (!bars || bars.t.length < 600) {
      await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "failed", failedStage: "S0-static", failedReason: `missing/short bars for ${sym}` });
      return { passed: false, stage: "S0-static" };
    }
    const sealIdx = bars.t.findIndex((t) => t >= sealTs);
    const slice = (a: Bars, lo: number, hi: number): Bars => ({ symbol: a.symbol, tf: a.tf, t: a.t.slice(lo, hi), o: a.o.slice(lo, hi), h: a.h.slice(lo, hi), l: a.l.slice(lo, hi), c: a.c.slice(lo, hi), v: a.v.slice(lo, hi), fundingT: a.fundingT, fundingR: a.fundingR });
    if (sealIdx >= 0) {
      barsBySym.set(sym, slice(bars, 0, sealIdx));
      if (bars.t.length - sealIdx > 60) sealedBySym.set(sym, slice(bars, sealIdx, bars.t.length));
    } else {
      barsBySym.set(sym, bars);
    }
  }

  const nTrials = await cx.query(api.candidates.familySeenCount, { familyHash: cand.familyHash });
  await cx.mutation(api.pipeline.bumpCounter, { key: "trials_total", by: 1 });

  const report = runGauntletCombination({ doc, barsBySym, sealedBySym: sealedBySym.size ? sealedBySym : undefined, sealTs, floors: cfg.floors, nTrialsTotal: Math.max(nTrials, 40), log });
  for (const s of report.stages) {
    await cx.mutation(api.pipeline.addGateReport, { candidateId, stage: s.stage, passed: s.passed, reason: s.reason, report: JSON.stringify(s.detail ?? {}).slice(0, 20_000), durationMs: s.durationMs });
  }
  const curvesJson = JSON.stringify(report.curves ?? {});

  if (!report.passed) {
    const partial = report.metrics.wfPooledSharpe !== undefined ? 0.5 * report.metrics.wfPooledSharpe : undefined;
    // BOOK/FORWARD-PAPER GATE: a combination that failed standalone S5cb-DSR but has a
    // genuinely risk-improving combined stream is exactly what we want forward-tested.
    if (cfg.book.marginalGate && report.failedStage === "S5cb-stats" && (report.failedReason ?? "").startsWith("DSR") && report.portfolioOos && report.portfolioOos.ret.length >= 100) {
      try {
        const admitted = await bookGatePromote(cx, cand, candidateId, report, cfg, ppy, log);
        if (admitted) return { passed: true, composite: report.metrics.portOosSharpe };
      } catch (e) { log(`combination book-gate skipped: ${e instanceof Error ? e.message.slice(0, 100) : e}`); }
    }
    await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "failed", failedStage: report.failedStage, failedReason: report.failedReason, metrics: JSON.stringify(report.metrics), curves: curvesJson, composite: partial });
    await cx.mutation(api.pipeline.addLesson, { source: cand.source, candidateId, stage: report.failedStage, text: `COMBINATION FAILED ${report.failedStage}: "${cand.name}" (${doc.mode}, ${doc.blocks.length} blocks) — ${report.failedReason}` });
    log(`COMBINATION FAILED at ${report.failedStage}: ${report.failedReason}`);
    return { passed: false, stage: report.failedStage };
  }

  await cx.mutation(api.paper.ensureAccount, { candidateId, startEquity: cfg.paperStartEquity });
  await cx.mutation(api.candidates.updateStage, {
    id: candidateId, stage: "incubating",
    metrics: JSON.stringify(report.metrics), bestParams: JSON.stringify(report.bestParams ?? {}),
    curves: curvesJson, composite: report.metrics.composite ?? report.metrics.portOosSharpe, incubationStartedAt: Date.now(),
  });
  await cx.mutation(api.pipeline.addLesson, { source: cand.source, candidateId, text: `COMBINATION PASSED: "${cand.name}" (${doc.mode}, ${doc.blocks.length} blocks, ${doc.alloc}) combined OOS Sharpe ${(report.metrics.portOosSharpe ?? 0).toFixed(2)}, dsr ${(report.metrics.dsr ?? 0).toFixed(2)} -> 30-day paper incubation.` });
  log(`COMBINATION PASSED -> incubating (combined OOS Sharpe ${(report.metrics.portOosSharpe ?? 0).toFixed(2)})`);
  return { passed: true, composite: report.metrics.composite };
}
