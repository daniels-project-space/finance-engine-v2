import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { AppConfig } from "../../../lib/appConfig";
import { MUTATION_OPS, type MutationHint } from "../../../engine/evolve";
import { type Arm } from "../../../engine/bandit";
import { mulberry32 } from "../../../engine/stats";
import type { StrategyDoc } from "../../../engine/types";
import type { BreedState, Parent } from "./types";

export async function loadBreedState(cx: ConvexHttpClient, cfg: AppConfig): Promise<BreedState> {
  // The GP lane (crossoverStrategies / mutateStrategy) only knows how to breed plain
  // DSL StrategyDocs. The sleeve families (xsection / trendbeta / iv / onchain /
  // core4 portfolio) carry a `kind` and have NO DSL longEntry/params — they have
  // their own dedicated generators on their own lanes. If one of them leaks into the
  // breeding pool (they can rank top of the leaderboard by composite), crossover does
  // `clone(donor.longExit)` on undefined (-> SyntaxError "undefined" is not valid
  // JSON) or `doc.params[x_*] = …` on an undefined params (-> TypeError "Cannot set
  // properties of undefined"). So we filter the parent pool to breedable DSL docs.
  const isBreedableDsl = (c: { dsl?: string }): boolean => {
    if (!c.dsl) return false;
    try {
      const d = JSON.parse(c.dsl) as { kind?: string; longEntry?: unknown; params?: unknown };
      return !d.kind && d.longEntry != null && d.params != null && typeof d.params === "object";
    } catch { return false; }
  };
  const champion = await cx.query(api.candidates.champion, {});
  const leaders = await cx.query(api.candidates.leaderboard, { limit: 12 });
  const parentRows = [...(champion && isBreedableDsl(champion) ? [champion] : []), ...leaders.filter((l) => l._id !== champion?._id && isBreedableDsl(l))];
  // Until strategies survive, breed from the best of the fallen — near-misses
  // that reached walk-forward with a positive partial composite are the gene pool.
  if (parentRows.length < 6) {
    const board = await cx.query(api.candidates.tournament, { limit: 30 });
    const have = new Set(parentRows.map((p) => p._id));
    for (const row of board) {
      if (have.has(row._id) || (row.composite ?? 0) <= 0.05 || !isBreedableDsl(row)) continue;
      parentRows.push(row);
      have.add(row._id);
      if (parentRows.length >= 10) break;
    }
  }
  const hintFor = (reason?: string): MutationHint => {
    if (!reason) return undefined;
    if (/maxDD|worst month/i.test(reason)) return "risk";
    if (/positive months/i.test(reason)) return "consistency";
    if (/portfolio|symbols </i.test(reason)) return "generalize";
    if (/sharpe/i.test(reason)) return "sharpe";
    return undefined;
  };
  const parents = parentRows.map((c) => {
    const doc = JSON.parse(c.dsl) as StrategyDoc;
    // children start from the parent's PROVEN parameters, not cold defaults
    if (c.bestParams) {
      try {
        const bp = JSON.parse(c.bestParams) as Record<string, number>;
        for (const [k, v] of Object.entries(bp)) {
          const spec = doc.params?.[k];
          if (spec && Number.isFinite(v)) spec.default = Math.min(spec.max, Math.max(spec.min, spec.int ? Math.round(v) : v));
        }
      } catch { /* keep defaults */ }
    }
    // GENERATION-STEER: how many of the 5 perps this parent was WF-positive on at
    // S4 (stored in metrics). Used to bias breeding toward cross-symbol generalizers
    // rather than single-symbol (BTC) overfits — the dominant cause of death.
    let crossSym = 0;
    try { crossSym = (JSON.parse(c.metrics ?? "{}") as { crossSymbolPositive?: number }).crossSymbolPositive ?? 0; } catch { /* none */ }
    return { doc, id: c._id as string, hint: hintFor(c.failedReason), composite: c.composite ?? 0, family: c.familyHash, crossSym };
  });

  // ---- intelligence upgrade: learned (Thompson) selection ----
  // Knowledge ledger read once per cycle. Empty => cold-start => uniform behavior.
  const ledger = await cx.query(api.ledger.ledgerSnapshot, {});
  const ledgerByMech = new Map(ledger.map((r) => [r.mechanism, r]));
  // Soft dead-end suppression from the failure memory: a recipe that keeps
  // dying at the sealed holdout / cross-symbol stage gets its Beta failure
  // param inflated (collapses its odds without zeroing them).
  // TOOLKIT lane: the `graft_macro` operator (graft a proven block onto an entry)
  // is only an eligible bandit arm when the toolkit is enabled (flag-reversible).
  const opsForBandit = MUTATION_OPS.filter((op) => op !== "graft_macro" || cfg.toolkit?.enabled === true);
  const recipeArms: Arm[] = opsForBandit.map((op) => {
    const key = `gp-op:${op}`;
    const r = ledgerByMech.get(key);
    const suppression = r ? 2 * r.failedSealed + r.failedS4 : 0;
    return { key, alpha: r?.alpha ?? 1, beta: r?.beta ?? 1, suppression };
  });
  const epsilon = Number(process.env.EVOLUTION_EPSILON ?? 0.15);
  const banditRng = mulberry32(((await cx.query(api.pipeline.getCounter, { key: "trials_total" })) || 1) * 2654435761 >>> 0);
  const ledgerMean = (mech: string) => {
    const r = ledgerByMech.get(mech);
    return r && r.meanComposite ? r.meanComposite : 0;
  };
  // global mean composite across all recipes (fresh/llm expected baseline)
  const globalMean = ledger.length
    ? ledger.reduce((s, r) => s + (r.meanComposite || 0) * r.compositeN, 0) / Math.max(1, ledger.reduce((s, r) => s + r.compositeN, 0))
    : 0;
  // fitness-proportional parent picker, weighted by composite (floored) AND by
  // cross-symbol reach: a parent WF-positive on more of the 5 perps gets bred more
  // often, so the gene pool drifts toward generalizers. 0/1 symbols => x1 (no
  // boost), each extra symbol adds 40% up to ~2.6x at the full 5/5. Composite still
  // dominates magnitude; this only re-ranks within the survivors. No gauntlet gate
  // is touched — purely a generation-side breeding preference.
  const parentWeights = parents.map((p) => Math.max(0.05, p.composite) * (1 + 0.4 * Math.max(0, (p.crossSym ?? 0) - 1)));
  const parentWeightSum = parentWeights.reduce((a, b) => a + b, 0);
  const pickParent = (): typeof parents[number] => {
    if (!parents.length) return parents[0];
    let r = banditRng() * parentWeightSum;
    for (let k = 0; k < parents.length; k++) { r -= parentWeights[k]; if (r <= 0) return parents[k]; }
    return parents[parents.length - 1];
  };
  const seedBase = (await cx.mutation(api.pipeline.bumpCounter, { key: "seed", by: 1 })) * 7919;
  return { champion, parents, ledger, recipeArms, epsilon, banditRng, ledgerMean, globalMean, pickParent, seedBase };
}
