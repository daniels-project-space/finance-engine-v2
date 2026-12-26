import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { AppConfig } from "../../../lib/appConfig";
import { isCombination, type CombinationDoc } from "../../../engine/combination";
import { generateCombination, mutateCombination, validateCombination } from "../../../engine/combinationGen";
import { generateXSection } from "../../../engine/xsectionGen";
import { generateIvSleeve } from "../../../engine/ivsleeveGen";
import { generateOcSleeve } from "../../../engine/onchainsleeveGen";
import { generateTrendBeta } from "../../../engine/trendbetaGen";
import type { Log } from "../types";
import type { BreedState, GenSummary, Proposal } from "./types";

export async function proposeSleeves(
  cx: ConvexHttpClient, cfg: AppConfig, log: Log, scale: number,
  state: BreedState, proposals: Proposal[], summary: GenSummary,
): Promise<void> {
  const { globalMean, seedBase } = state;
  // ---- CROSS-SECTIONAL lane (momentum + PURE non-momentum, long-flat) -------
  // Universe-wide rank sleeves routed to the adapted gauntlet (S4 skipped). The
  // first cycle showed trend-flavored sleeves re-correlate with the momentum
  // cluster (0.79-0.92), so the lane now PRIORITIZES pure NON-MOMENTUM rank
  // signals (funding-carry / basis-dislocation / OI-washout / LSR-contrarian) —
  // each driven purely by microstructure with NO trend term — to seek a sleeve
  // that is positive AND orthogonal to momentum. Reversal omitted (spike: dead).
  if (cfg.xsection?.enabled) {
    const flavors: import("../../../engine/xsectionGen").XSectionFlavor[] = [
      "carry_funding", "basis_disloc", "oi_washout", "lsr_contrarian", "liquidity", "size", "trend", "trend_composite",
    ];
    const xsN = Math.max(1, Math.round((cfg.xsection.perCycle ?? 4) * scale));
    for (let i = 0; i < xsN; i++) {
      const flavor = flavors[i % flavors.length];
      const xdoc = generateXSection(seedBase + 200_000 + i, flavor);
      proposals.push({ doc: xdoc, source: "xsection", mechanism: (xdoc as { mechanism?: string }).mechanism ?? "xsection", expectedComposite: globalMean, wild: false });
      summary.fresh++;
    }
  }

  // ---- IV-TIMING lane (options-IV, the orthogonal diversifier) --------------
  // Long-flat BTC/ETH perp timing on the Deribit DVOL implied-vol regime. The
  // first genuinely-orthogonal sleeve family (~0.18 corr to momentum). Routes to
  // the adapted IV gauntlet + the book gate. Gated by cfg.ivsleeve.enabled.
  if (cfg.ivsleeve?.enabled) {
    const ivN = Math.max(1, Math.round((cfg.ivsleeve.perCycle ?? 2) * scale));
    for (let i = 0; i < ivN; i++) {
      const ivdoc = generateIvSleeve(seedBase + 300_000 + i);
      proposals.push({ doc: ivdoc, source: "ivsleeve", mechanism: "iv_timing", expectedComposite: globalMean, wild: false });
      summary.fresh++;
    }
  }

  // ---- ON-CHAIN TIMING lane (MVRV/NVT valuation, the strongest sleeve found) -
  // Long-flat BTC/ETH perp timing on the on-chain valuation regime (long when
  // cheap). The A/B winner (BTC MVRV OOS 0.96). Routes to the adapted on-chain
  // gauntlet + the book gate. Gated by cfg.ocsleeve.enabled.
  if (cfg.ocsleeve?.enabled) {
    const ocN = Math.max(1, Math.round((cfg.ocsleeve.perCycle ?? 2) * scale));
    for (let i = 0; i < ocN; i++) {
      const ocdoc = generateOcSleeve(seedBase + 400_000 + i);
      proposals.push({ doc: ocdoc, source: "onchain", mechanism: "oc_valuation", expectedComposite: globalMean, wild: false });
      summary.fresh++;
    }
  }

  // TREND-BETA lane: risk-managed long beta (long-flat close>SMA) on BTC/ETH/SOL.
  // The "safer than HODL" family — captures the up-trend, sits out deep bears.
  // Routes to the adapted trend gauntlet + the book/forward-paper gate. Gated by
  // cfg.trendbeta.enabled.
  if (cfg.trendbeta?.enabled) {
    const tbN = Math.max(1, Math.round((cfg.trendbeta.perCycle ?? 3) * scale));
    for (let i = 0; i < tbN; i++) {
      const tbdoc = generateTrendBeta(seedBase + 500_000 + i);
      proposals.push({ doc: tbdoc, source: "trendbeta", mechanism: "trend_beta", expectedComposite: globalMean, wild: false });
      summary.fresh++;
    }
  }

  // COMBINATION lane: the strategy-COMBINATION / portfolio-composition generator —
  // the #1 capability gap. Generates COMBINED candidates (multi-coin PORTFOLIOS like
  // Daniel's CORE-4, and OVERLAYS like trend×regime) judged by the gauntlet as ONE
  // unit (the COMBINED OOS stream through the SAME floors/DSR/bootstrap). Mechanism
  // attribution: "portfolio" / "overlay" so the bandit learns which combos survive.
  // Gated by cfg.combination.enabled (default off; flag-reversible).
  if (cfg.combination?.enabled) {
    const cbN = Math.max(1, Math.round((cfg.combination.perCycle ?? 4) * scale));
    // REFINEMENT (breed-from-winners): half the cycle is BRED from combinations that
    // already reached incubation/eligibility (local search around proven Sharpe-1.2+
    // structures via mutateCombination); the rest stay fresh-random for exploration.
    let winners: CombinationDoc[] = [];
    try {
      const pool = [
        ...await cx.query(api.candidates.listByStage, { stage: "incubating", limit: 50 }),
        ...await cx.query(api.candidates.listByStage, { stage: "eligible", limit: 50 }),
      ];
      winners = pool.map((c) => { try { const d = JSON.parse(c.dsl); return isCombination(d) ? d : null; } catch { return null; } }).filter((d): d is CombinationDoc => !!d);
    } catch { /* no winners yet -> all fresh */ }
    const nBred = winners.length ? Math.round(cbN * 0.5) : 0;
    for (let i = 0; i < cbN; i++) {
      const cbdoc = i < nBred ? mutateCombination(winners[i % winners.length], seedBase + 650_000 + i) : generateCombination(seedBase + 600_000 + i);
      if (validateCombination(cbdoc).length > 0) continue;
      const mech = (i < nBred ? "bred_" : "") + (cbdoc.mode === "overlay" ? "overlay" : "portfolio");
      proposals.push({ doc: cbdoc, source: "combination", mechanism: mech, expectedComposite: globalMean, wild: false });
      summary.fresh++;
    }
    log(`combination lane ON (${cbN}/cycle: ${nBred} bred from ${winners.length} winners + ${cbN - nBred} fresh)`);
  }
}
