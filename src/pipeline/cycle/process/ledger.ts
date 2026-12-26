import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { todayKey } from "../../../lib/appConfig";
import type { Log } from "../types";

export function makeFinalizeLedger(
  cx: ConvexHttpClient,
  candidateId: Id<"candidates">,
  cand: { source: string; hypothesis: string; mechanism?: string; premium?: string },
  log: Log,
) {
  const SURPRISE_THRESHOLD = Number(process.env.EVOLUTION_SURPRISE ?? 0.25);
  return async (reachedStage: string, composite?: number, promoted = false) => {
    try {
      const res = await cx.mutation(api.ledger.recordOutcome, { candidateId, reachedStage, composite, promoted }) as
        { surprise: number | null; mechanism?: string; wild?: boolean } | null;
      const surprise = res?.surprise ?? null;
      const mech = res?.mechanism ?? cand.mechanism ?? "unknown";
      const wild = res?.wild ?? false;
      if (surprise !== null && composite !== undefined) {
        await cx.mutation(api.candidates.setSurprise, { id: candidateId, surprise });
        await cx.mutation(api.pipeline.bumpCounter, { key: todayKey("surprise_n"), by: 1 });
        // surprise gating: a recipe must have a few attempts before a "beat"
        // counts (avoids first-win noise), and the margin must clear the bar.
        const attempts = (await cx.query(api.ledger.mechanismMean, { mechanism: mech })).attempts;
        if (surprise >= SURPRISE_THRESHOLD && attempts >= 3) {
          await cx.mutation(api.pipeline.bumpCounter, { key: todayKey("surprise_hits"), by: 1 });
          await cx.mutation(api.ledger.recordSurprise, {
            candidateId, mechanism: mech, expected: composite - surprise, actual: composite, surprise, wild, reachedStage,
          });
          await cx.mutation(api.pipeline.addLesson, {
            source: cand.source, candidateId, stage: reachedStage,
            text: `SURPRISE +${surprise.toFixed(2)}: ${wild ? "wild " : ""}recipe "${mech}" beat its expectation (composite ${composite.toFixed(2)}) reaching ${reachedStage} — ${cand.hypothesis.slice(0, 90)}`,
          });
        }
      }
    } catch (e) { log(`ledger finalize skipped: ${e instanceof Error ? e.message.slice(0, 80) : e}`); }
    // WAVE-3b ADDITIVE: attribute the outcome to the candidate's premium family
    // so the engine learns which premia pay. Independent best-effort block — a
    // premiumStats hiccup must never affect the gauntlet or the mechanism ledger.
    try {
      const premium = (cand as { premium?: string }).premium;
      if (premium) await cx.mutation(api.premium.recordPremiumOutcome, { premium, reachedStage, composite });
    } catch (e) { log(`premium finalize skipped: ${e instanceof Error ? e.message.slice(0, 80) : e}`); }
  };
}
