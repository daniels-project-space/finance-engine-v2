
import { premiumCatalogText, PREMIUM_FAMILIES } from "../premia";
import { MACRO_CATALOG_TEXT } from "../toolkit";
import { DSL_GUIDE } from "./guide";

export function buildPrompt(lessons: string[], marketNotes: string, nProposals: number, championSummary: string, icRanking = ""): string {
  return `${DSL_GUIDE}
${icSection(icRanking)}
## Current champion
${championSummary || "none yet"}

## Journal of recent lessons (what failed/succeeded and why — do NOT repeat failures)
${lessons.length ? lessons.map((l) => `- ${l}`).join("\n") : "- (no lessons yet)"}

## Market notes
${marketNotes || "(none)"}

## How to think (MECHANISM-FIRST — reason like a quant, top-down)
A hand-built 2-rule strategy (trend gated by a chop filter) beat every complex auto-generated one. WHY: it reasoned MARKET-STRUCTURE -> MECHANISM -> MINIMAL implementation. Do the same:
 1. Name a market-structure REGIME or FRICTION (trend vs chop vs range; crowding/funding; volatility clustering; breakout participation; carry).
 2. State the MECHANISM that exploits it + WHY the edge persists (who is on the other side / what friction creates it) — falsifiable.
 3. Implement it MINIMALLY: 1-4 params, a handful of nodes. SIMPLE = ROBUST. A 40-node monster overfits and dies in walk-forward; a 2-rule mechanism survives.

Proven mechanism archetypes in the library (build on / vary / COMBINE these, or propose genuinely new ones with a clear rationale):
 - trend + chop/regime filter (MA gated by ADX>thr or choppiness<thr — the winner)
 - breakout + volume-confirmation + trailing stop (Wyckoff markup)
 - mean-reversion ONLY in a range regime (low ADX / high choppiness)
 - time-series momentum + trend filter (TSMOM)
 - vol-regime trend (trade only when realized-vol percentile is moderate, not extreme)
 - donchian breakout + trend filter; funding-carry tilt (long when funding low/negative)
 - regime-SWITCH (trend-follow when trending, mean-revert in range) — one regime-conditional strategy

${MACRO_CATALOG_TEXT}

Propose ${nProposals} strategies. Each = ONE coherent mechanism (NOT a kitchen-sink of indicators), with the structural hypothesis + the MINIMAL implementation. STRONGLY prefer few params/nodes. Diversify the mechanisms (don't submit ${nProposals} trend variants). Use the regime/chop ops (adx, choppiness, effratio), volume confirmation, and the trailing stop where the mechanism calls for them.`;
}

// CALIBRATION PASS: empirically-predictive-signal section for IC-steered prompts.
// Injected only when the caller passes a non-empty ranking (cold-start safe).
function icSection(icRanking: string): string {
  if (!icRanking) return "";
  return `
## Empirically predictive signals (measured IC-IR over the dev period — PREFER these)
The following signals have the strongest measured information coefficient (predictive
power) on forward returns. Crypto-native inputs (basis / funding / OI dynamics) that
rank highly are real edges — bias your designs toward the predictive signals below,
not arbitrary price math:
${icRanking}
`;
}
export function buildPremiumPrompt(lessons: string[], marketNotes: string, nProposals: number, championSummary: string, icRanking = ""): string {
  return `${DSL_GUIDE}
${icSection(icRanking)}
## Risk-premium taxonomy (you MUST anchor every strategy to one of these families)
A trading edge only persists if it harvests a structural RISK PREMIUM — a reason
someone on the other side reliably pays. Choose a target family, then build rules
that harvest IT with the signals listed for that family.
${premiumCatalogText()}

## Current champion
${championSummary || "none yet"}

## Journal of recent lessons (what failed/succeeded and why — do NOT repeat failures)
${lessons.length ? lessons.map((l) => `- ${l}`).join("\n") : "- (no lessons yet)"}

## Market notes
${marketNotes || "(none)"}

Propose ${nProposals} strategies, EACH targeting a DIFFERENT premium family. For each, in this ORDER:
 1. "premium": the target family (exactly one of: ${PREMIUM_FAMILIES.join(", ")}).
 2. "mechanism": the economic mechanism — WHO is on the other side and WHAT friction makes them pay. NO vibes. This is REQUIRED and a proposal with an empty or generic mechanism is rejected.
 3. "hypothesis": a FALSIFIABLE statement — what observable would prove this edge does NOT exist.
 4. "strategy": the DSL strategy that harvests that premium using its relevant signals.
A strategy whose structure does not actually use the signals of its claimed premium is a weak proposal — make the rules harvest the premium you named.`;
}
