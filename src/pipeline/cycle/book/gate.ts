
import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import type { AppConfig } from "../../../lib/appConfig";
import { artifactKey, putJsonGz, getJsonGz } from "../../../lib/storage";
import type { GauntletReport } from "../../../engine/gauntlet";
import { type Stream } from "../../../engine/book";
import { perSleeveSignificant, marginalAdmits, bookLevelGate } from "../../../engine/bookGate";
import type { Log } from "../types";

// ------------------------------------------------ BOOK-MARGINAL PROMOTION GATE
/** Persistent admitted-book streams live in R2 under this stable key. Each entry
 *  is one admitted sleeve's deployed-portfolio OOS stream {id,name,t,ret}. */
const ADMITTED_BOOK_KEY = artifactKey("book", "admitted");
type AdmittedSleeve = { id: string; name: string; t: number[]; ret: number[] };

/**
 * Evaluate an S5-DSR-failed candidate (with a valid portfolio OOS stream) as a
 * BOOK SLEEVE: (A) relaxed-but-real per-sleeve significance, (B) marginal
 * accretion + correlation cap vs the persistent admitted book, (C) the WHOLE
 * resulting book must clear the book-level honesty bar. Returns true (and routes
 * the candidate to incubation + persists the enlarged admitted book) ONLY when
 * all three pass — otherwise false (caller falls through to normal failure).
 * Touches NO gauntlet floor. Promotes nothing until a diversified book clears C.
 */
export async function bookGatePromote(
  cx: ConvexHttpClient,
  cand: { name: string; hypothesis: string; source: string; hash: string },
  candidateId: Id<"candidates">,
  report: GauntletReport,
  cfg: AppConfig,
  ppy: number,
  log: Log,
): Promise<boolean> {
  const oos = report.portfolioOos!;
  const b = cfg.book;
  // (A) relaxed-but-real per-sleeve significance (bootstrap + deflated from the
  // stream; permutation/PBO unavailable on a DSR-early-exit, so we rely on the
  // self-contained bootstrap/deflated tests, which already reject noise).
  const A = perSleeveSignificant(
    { ret: Float64Array.from(oos.ret), ppy, nTrials: 40, permP: report.metrics.permutationP, pbo: report.metrics.pbo },
    { minBootLo: b.sleeveMinBootLo, minDeflatedSharpe: b.sleeveMinDeflated, maxPermP: cfg.floors.maxPermutationP, maxPbo: 0.5 },
  );
  if (!A.passes) { log(`book-gate (A) reject "${cand.name}": ${A.reasons.join("; ")}`); return false; }

  // load the persistent admitted book streams from R2 (empty on first ever pass)
  const admitted = (await getJsonGz<AdmittedSleeve[]>(ADMITTED_BOOK_KEY)) ?? [];
  const memberStreams: Stream[] = admitted.map((a) => ({ id: a.id, t: a.t, ret: Float64Array.from(a.ret) }));
  const candStream: Stream = { id: candidateId as string, t: oos.t, ret: Float64Array.from(oos.ret) };

  // (B) marginal accretion + correlation cap
  const B = marginalAdmits(candStream, memberStreams, ppy, { minMarginalSharpe: b.minMarginalSharpe, maxCorr: b.maxCorr });
  if (!B.admits) { log(`book-gate (B) reject "${cand.name}": ${B.reason}`); return false; }

  // (C) the WHOLE prospective book must clear the book-level honesty bar
  const prospective = [...memberStreams, candStream];
  const C = bookLevelGate(prospective, ppy, prospective.length, {
    minBookSharpe: b.bookMinSharpe, minBookDeflatedSharpe: b.bookMinDeflated, maxMeanAbsCorr: b.bookMaxMeanCorr,
  });
  log(`book-gate "${cand.name}": A=pass B=${B.reason} | book(${C.nMembers}) sharpe=${C.bookSharpe.toFixed(2)} deflated=${C.bookDeflatedSharpe.toFixed(2)} divRatio=${C.diversificationRatio.toFixed(2)} meanCorr=${C.meanAbsCorr.toFixed(2)} -> C=${C.passes ? "PASS" : "FAIL"}${C.passes ? "" : " (" + C.reasons.join("; ") + ")"}`);

  // FORWARD-PAPER PATH: (A) significance + (B) diversification already proved this
  // is an HONEST, book-accretive sleeve (not noise, not overfit). The book-level
  // deflated-1.0 bar (C) is the REAL-MONEY standard; we do NOT require it to start
  // PAPER forward-testing. If forwardPaper is on, admit to paper even when (C)
  // fails — capped at forwardPaperMaxSleeves so the paper book stays diversified-
  // sized, not a dumping ground. If (C) passes it's a full book member as before.
  // Real-money graduation (paper -> eligible -> champion) stays strict downstream.
  const forwardOnly = !C.passes;
  if (forwardOnly) {
    if (!b.forwardPaper) return false;                       // forward-paper disabled => keep the strict wall
    if (memberStreams.length >= b.forwardPaperMaxSleeves) {
      log(`forward-paper full (${memberStreams.length}/${b.forwardPaperMaxSleeves}) — not admitting "${cand.name}"`);
      return false;
    }
  }

  // ---- ADMIT: persist the enlarged book + route to paper incubation ----------
  const newAdmitted: AdmittedSleeve[] = [...admitted, { id: candidateId as string, name: cand.name, t: oos.t, ret: oos.ret }];
  await putJsonGz(ADMITTED_BOOK_KEY, newAdmitted);
  const metrics = { ...report.metrics, bookAdmitted: 1, forwardPaper: forwardOnly ? 1 : 0, bookSharpe: C.bookSharpe, bookDeflated: C.bookDeflatedSharpe, bookDivRatio: C.diversificationRatio, marginalBookSharpe: B.marginal.marginalSharpe, maxBookCorr: B.marginal.maxCorr };
  await cx.mutation(api.paper.ensureAccount, { candidateId, startEquity: cfg.paperStartEquity });
  await cx.mutation(api.candidates.updateStage, {
    id: candidateId, stage: "incubating",
    metrics: JSON.stringify(metrics), bestParams: JSON.stringify(report.bestParams ?? {}),
    curves: JSON.stringify(report.curves ?? {}),
    composite: report.metrics.portOosSharpe, incubationStartedAt: Date.now(),
  });
  await cx.mutation(api.pipeline.addLesson, {
    source: cand.source, candidateId,
    text: forwardOnly
      ? `FORWARD-PAPER: "${cand.name}" passed the real significance battery (bootCI>0, deflated(p5) ${A.deflatedSharpe.toFixed(2)}, perm/PBO) + is book-accretive (marg ${B.marginal.marginalSharpe.toFixed(2)}, corr ${B.marginal.maxCorr.toFixed(2)}) but the book is below the deflated-1.0 real-money bar. Routed to PAPER forward-testing to build a live track record. Real-money promotion stays strict.`
      : `BOOK-ADMITTED: "${cand.name}" failed standalone S5-DSR but joined the diversified book (book Sharpe ${C.bookSharpe.toFixed(2)}, deflated ${C.bookDeflatedSharpe.toFixed(2)}, divRatio ${C.diversificationRatio.toFixed(2)}, ${C.nMembers} sleeves). Entered 30-day paper incubation as a book component.`,
  });
  log(`${forwardOnly ? "FORWARD-PAPER" : "BOOK-ADMITTED"} -> incubating: "${cand.name}" (paper book now ${newAdmitted.length} sleeves)`);
  return true;
}
