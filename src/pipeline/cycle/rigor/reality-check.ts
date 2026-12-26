
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { realityCheck } from "../../../engine/rigor";
import type { Log } from "../types";
import { getAppConfig } from "../config";
import type { ShadowOosCollector } from "../process/types";

// ----------------------------------------------- Feature 3: batch Reality Check
export interface RealityCheckBatchResult {
  ran: boolean;
  nCandidates: number;
  bestName?: string;
  bestRcP?: number;
  bestSpaP?: number;
  perCandidateP?: { candidateId: string; name: string; familyWiseP: number }[];
  note?: string;
}

/**
 * White's Reality Check / Hansen's SPA over the cycle's S4+ survivors (those
 * that produced a deployed-portfolio OOS stream). SHADOW MODE: stores a
 * run-level metric + per-candidate family-wise p on each candidate's metrics
 * JSON, and logs the result. NEVER changes a pass/fail or composite.
 *
 * Call ONCE at the end of a cycle with the collector populated by
 * processCandidate(..., { shadowCollector }).
 */
export async function runRealityCheckBatch(
  cx: ConvexHttpClient, collector: ShadowOosCollector, log: Log,
): Promise<RealityCheckBatchResult> {
  const cfg = await getAppConfig(cx);
  if (!cfg.shadowRigor.compute || !cfg.shadowRigor.realityCheck) return { ran: false, nCandidates: collector.length, note: "disabled" };
  if (collector.length < 2) return { ran: false, nCandidates: collector.length, note: "need >=2 S4+ survivors" };

  const rc = realityCheck(collector.map((c) => c.ret), { nReps: cfg.shadowRigor.rcReps });
  const best = rc.bestIndex >= 0 ? collector[rc.bestIndex] : undefined;
  const per = collector.map((c, i) => ({ candidateId: c.candidateId, name: c.name, familyWiseP: rc.perCandidateP[i] }));

  // shadow-persist: merge familyWiseP into each candidate's metrics JSON (best-effort)
  for (const p of per) {
    try {
      const cand = await cx.query(api.candidates.get, { id: p.candidateId as Id<"candidates"> });
      if (!cand) continue;
      const m = cand.metrics ? JSON.parse(cand.metrics) : {};
      m.rcFamilyWiseP = p.familyWiseP;
      m.rcWouldFail = p.familyWiseP > cfg.shadowRigor.rcWarnAt;
      await cx.mutation(api.candidates.updateStage, { id: p.candidateId as Id<"candidates">, stage: cand.stage, metrics: JSON.stringify(m) });
    } catch (e) { log(`RC metric patch skipped: ${e instanceof Error ? e.message.slice(0, 80) : e}`); }
  }

  log(`shadow-rigor RC: ${collector.length} survivors, best="${best?.name}" familyWiseP=${rc.bestRcP.toFixed(3)} spaP=${rc.bestSpaP.toFixed(3)} (warnAt ${cfg.shadowRigor.rcWarnAt})${rc.bestRcP > cfg.shadowRigor.rcWarnAt ? " WOULD-FAIL" : ""}`);
  return { ran: true, nCandidates: collector.length, bestName: best?.name, bestRcP: rc.bestRcP, bestSpaP: rc.bestSpaP, perCandidateP: per };
}
