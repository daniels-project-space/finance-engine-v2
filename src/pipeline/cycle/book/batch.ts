
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { buildBook, marginalContribution, bookQualifies, type Stream } from "../../../engine/book";
import type { Log } from "../types";
import { getAppConfig } from "../config";
import type { ShadowOosCollector } from "../process/types";

// ----------------------------------------------- Feature A: diversification book
export interface BookBatchResult {
  ran: boolean;
  nMembers: number;
  bookSharpe?: number;
  meanAbsCorr?: number;
  note?: string;
}

/**
 * Build the WAVE-2 SHADOW diversification book from this cycle's S4+ survivors'
 * deployed-portfolio OOS streams (ERC risk-parity weighting), persist it to the
 * Convex `book` singleton, and write each survivor's marginal contribution
 * (book-Sharpe lift, max book correlation, bookQualifies flag) onto its metrics
 * JSON. SHADOW MODE: NEVER changes promotion or the composite.
 *
 * Build inputs are the cycle's S4+ survivors (the streams available in-memory).
 * Until candidates actually survive, the collector is empty and the book stays
 * empty — the machinery still runs and persists an empty book. Cross-cycle
 * incubating candidates are not re-streamed here (their raw OOS paths are not
 * persisted); the book is rebuilt each cycle from the freshest survivors.
 *
 * Call ONCE at the end of a cycle with the same collector used for the RC batch.
 */
export async function runBookBatch(
  cx: ConvexHttpClient, collector: ShadowOosCollector, log: Log, ppy = 8760,
): Promise<BookBatchResult> {
  const cfg = await getAppConfig(cx);
  if (!cfg.book.enabled) return { ran: false, nMembers: collector.length, note: "disabled" };

  const streams: Stream[] = collector.map((c) => ({ id: c.candidateId, t: c.t, ret: c.ret }));
  const book = buildBook(streams, ppy);

  // persist the book singleton (best-effort)
  try {
    await cx.mutation(api.book.upsert, {
      members: book.members.map((m, i) => ({
        candidateId: streams[i]?.id ?? "?",
        name: collector[i]?.name ?? "?",
        weight: m.weight,
        riskContrib: m.riskContrib,
        standaloneSharpe: m.standaloneSharpe,
      })),
      weights: book.weights,
      stats: book.stats,
      meanAbsCorr: book.meanAbsCorr,
    });
  } catch (e) { log(`book upsert skipped: ${e instanceof Error ? e.message.slice(0, 80) : e}`); }

  // per-survivor marginal contribution vs the OTHER members (leave-one-out), and
  // shadow-persist marginalBookSharpe / maxBookCorr / bookQualifies onto metrics.
  for (let i = 0; i < collector.length; i++) {
    const candidate: Stream = streams[i];
    const others = streams.filter((_, j) => j !== i);
    const mc = marginalContribution(candidate, others, ppy);
    const qualifies = bookQualifies(mc, { minMarginalSharpe: cfg.book.minMarginalSharpe, maxCorr: cfg.book.maxCorr });
    try {
      const cand = await cx.query(api.candidates.get, { id: collector[i].candidateId as Id<"candidates"> });
      if (!cand) continue;
      const m = cand.metrics ? JSON.parse(cand.metrics) : {};
      m.marginalBookSharpe = mc.marginalSharpe;
      m.maxBookCorr = mc.maxCorr;
      m.bookQualifies = qualifies;
      await cx.mutation(api.candidates.updateStage, { id: collector[i].candidateId as Id<"candidates">, stage: cand.stage, metrics: JSON.stringify(m) });
      log(`shadow-book: "${collector[i].name}" marginalSharpe=${mc.marginalSharpe.toFixed(2)} maxCorr=${mc.maxCorr.toFixed(2)} qualifies=${qualifies ? "Y" : "N"}`);
    } catch (e) { log(`book metric patch skipped: ${e instanceof Error ? e.message.slice(0, 80) : e}`); }
  }

  log(`shadow-book: ${book.members.length} members, bookSharpe=${book.stats.sharpe.toFixed(2)} meanAbsCorr=${book.meanAbsCorr.toFixed(2)} weights=[${book.weights.map((w) => w.toFixed(2)).join(", ")}]`);
  return { ran: true, nMembers: book.members.length, bookSharpe: book.stats.sharpe, meanAbsCorr: book.meanAbsCorr };
}
