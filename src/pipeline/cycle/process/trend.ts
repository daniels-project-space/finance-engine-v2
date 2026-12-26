
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import type { AppConfig } from "../../../lib/appConfig";
import { loadBars, attachOnchain } from "../../../lib/data";
import { runGauntletTrend } from "../../../engine/gauntlet";
import { buildTrendDaily, type TrendBetaDoc, type TrendDaily } from "../../../engine/trendbeta";
import { PPY, type Bars } from "../../../engine/types";
import type { Log } from "../types";
import type { ProcessResult } from "./types";
import { bookGatePromote } from "../book/gate";

// ====================================================================
// TREND-BETA candidate processing (risk-managed long-beta sleeve). Single-coin
// daily stream -> adapted trend gauntlet (S4 cross-symbol skipped). Same floors +
// same validated DSR/bootstrap math. Promotion routes through the book/forward-
// paper gate, like the other orthogonal sleeves.
// ====================================================================
export async function processTrendCandidate(
  cx: ConvexHttpClient,
  candidateId: Id<"candidates">,
  cand: { name: string; hypothesis: string; source: string; hash: string; familyHash: string },
  doc: TrendBetaDoc,
  cfg: AppConfig,
  sealTs: number,
  log: Log,
): Promise<ProcessResult> {
  await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "gauntlet" });
  const ppy = 365;
  const bars = await loadBars(doc.symbol, "1d");
  if (!bars) {
    await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "failed", failedStage: "S0-static", failedReason: "missing perp bars" });
    return { passed: false, stage: "S0-static" };
  }
  const daily: TrendDaily = buildTrendDaily(bars);
  if (daily.t.length < 400) {
    await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "failed", failedStage: "S0-static", failedReason: `not enough daily bars for ${doc.symbol}` });
    return { passed: false, stage: "S0-static" };
  }
  const sealIdx = daily.t.findIndex((t) => t >= sealTs);
  const sl = <T>(a: T[]): T[] => sealIdx >= 0 ? a.slice(sealIdx) : [];
  const dailySealed: TrendDaily | undefined = sealIdx >= 0 && daily.t.length - sealIdx > 60
    ? { t: sl(daily.t), ret: sl(daily.ret), close: sl(daily.close), funding: sl(daily.funding) }
    : undefined;

  const nTrials = await cx.query(api.candidates.familySeenCount, { familyHash: cand.familyHash });
  await cx.mutation(api.pipeline.bumpCounter, { key: "trials_total", by: 1 });

  const report = runGauntletTrend({ doc, daily, dailySealed, sealTs, floors: cfg.floors, nTrialsTotal: Math.max(nTrials, 40), log });
  for (const s of report.stages) {
    await cx.mutation(api.pipeline.addGateReport, { candidateId, stage: s.stage, passed: s.passed, reason: s.reason, report: JSON.stringify(s.detail ?? {}).slice(0, 20_000), durationMs: s.durationMs });
  }
  const curvesJson = JSON.stringify(report.curves ?? {});

  if (!report.passed) {
    const partial = report.metrics.wfPooledSharpe !== undefined ? 0.5 * report.metrics.wfPooledSharpe : undefined;
    // BOOK/FORWARD-PAPER GATE: a trend-beta sleeve that failed standalone S5tb-DSR
    // is exactly the risk-managed-beta we want forward-tested — route it through
    // the same book-marginal / forward-paper gate.
    if (cfg.book.marginalGate && report.failedStage === "S5tb-stats" && (report.failedReason ?? "").startsWith("DSR") && report.portfolioOos && report.portfolioOos.ret.length >= 100) {
      try {
        const admitted = await bookGatePromote(cx, cand, candidateId, report, cfg, ppy, log);
        if (admitted) return { passed: true, composite: report.metrics.portOosSharpe };
      } catch (e) { log(`trend book-gate skipped: ${e instanceof Error ? e.message.slice(0, 100) : e}`); }
    }
    await cx.mutation(api.candidates.updateStage, { id: candidateId, stage: "failed", failedStage: report.failedStage, failedReason: report.failedReason, metrics: JSON.stringify(report.metrics), curves: curvesJson, composite: partial });
    await cx.mutation(api.pipeline.addLesson, { source: cand.source, candidateId, stage: report.failedStage, text: `TRENDBETA FAILED ${report.failedStage}: "${cand.name}" — ${report.failedReason}` });
    log(`TRENDBETA FAILED at ${report.failedStage}: ${report.failedReason}`);
    return { passed: false, stage: report.failedStage };
  }

  await cx.mutation(api.paper.ensureAccount, { candidateId, startEquity: cfg.paperStartEquity });
  await cx.mutation(api.candidates.updateStage, {
    id: candidateId, stage: "incubating",
    metrics: JSON.stringify(report.metrics), bestParams: JSON.stringify(report.bestParams ?? {}),
    curves: curvesJson, composite: report.metrics.composite ?? report.metrics.portOosSharpe, incubationStartedAt: Date.now(),
  });
  await cx.mutation(api.pipeline.addLesson, { source: cand.source, candidateId, text: `TRENDBETA PASSED: "${cand.name}" risk-managed-beta sleeve (OOS Sharpe ${(report.metrics.portOosSharpe ?? 0).toFixed(2)}, dsr ${(report.metrics.dsr ?? 0).toFixed(2)}) -> 30-day paper incubation.` });
  log(`TRENDBETA PASSED -> incubating (OOS Sharpe ${(report.metrics.portOosSharpe ?? 0).toFixed(2)})`);
  return { passed: true, composite: report.metrics.composite };
}
