import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { AppConfig } from "../../../lib/appConfig";
import { canonicalHash } from "../../../engine/dsl";
import { crossoverStrategies, mutateStrategy, randomStrategy, mechanismFirstStrategy, mechanismKeys, recipeOf, type MutationOp } from "../../../engine/evolve";
import { SEED_LIBRARY } from "../../../engine/library";
import { IMPORTED_LIBRARY, LEGACY_VPS_LIBRARY } from "../../../engine/imports";
import { thompsonPick, antiThompsonPick } from "../../../engine/bandit";
import type { StrategyDoc } from "../../../engine/types";
import type { Log } from "../types";
import type { BreedState, GenSummary, Proposal } from "./types";

export async function proposeLibraryAndGp(
  cx: ConvexHttpClient, cfg: AppConfig, log: Log, scale: number,
  state: BreedState, proposals: Proposal[], summary: GenSummary,
): Promise<void> {
  const { parents, ledger, recipeArms, epsilon, banditRng, ledgerMean, globalMean, pickParent, seedBase } = state;
  // Library backfill: any research-backed seed or imported published strategy
  // not yet registered goes first. The founders anchor the ranking.
  for (const seedDoc of SEED_LIBRARY) {
    const hash = canonicalHash(seedDoc);
    if (!(await cx.query(api.candidates.hashExists, { hash }))) {
      proposals.push({ doc: seedDoc, source: "seed", mechanism: "seed" });
    }
  }
  for (const impDoc of IMPORTED_LIBRARY) {
    const hash = canonicalHash(impDoc);
    if (!(await cx.query(api.candidates.hashExists, { hash }))) {
      proposals.push({ doc: impDoc, source: "imported", mechanism: "imported" });
    }
  }
  // Legacy VPS source is intentionally separate from research imports. It is a
  // provenance label for mechanisms that did not pass their old validation,
  // not a path around the v2 acceptance, sealed, or paper-only gates.
  for (const legacyDoc of LEGACY_VPS_LIBRARY) {
    const hash = canonicalHash(legacyDoc);
    if (!(await cx.query(api.candidates.hashExists, { hash }))) {
      proposals.push({ doc: legacyDoc, source: "legacy-vps", mechanism: "legacy-vps" });
    }
  }

  const gpN = Math.round(cfg.evo.batchGp * scale);
  // force ~10% of GP children to be deliberately WILD (anti-Thompson recipe) so
  // exploration never collapses even when one operator dominates the ledger.
  const wildQuota = ledger.length ? Math.max(1, Math.round(0.1 * gpN)) : 0;
  let wildUsed = 0;
  // NOVELTY RETRY: ~75-80% of raw GP/crossover output was re-rolling already-seen
  // hashes and dying at the dedupe gate below — wasted slots. Re-roll a colliding
  // child with a shifted seed (bounded) so the batch ships mostly-new genomes.
  const batchHashes = new Set<string>();
  const isNovel = async (doc: StrategyDoc): Promise<boolean> => {
    try {
      const h = canonicalHash(doc);
      if (batchHashes.has(h)) return false;
      if (await cx.query(api.candidates.hashExists, { hash: h })) return false;
      batchHashes.add(h);
      return true;
    } catch { return true; } // let the validator/dedupe gate decide later
  };
  for (let i = 0; i < gpN && parents.length > 0; i++) {
    const seed = seedBase + i;
    if (parents.length >= 2 && i % 4 === 3) {
      const a = pickParent(), b = pickParent();
      let xdoc = crossoverStrategies(a.doc, b.doc, seed);
      for (let att = 1; att <= 3 && !(await isNovel(xdoc)); att++) xdoc = crossoverStrategies(a.doc, b.doc, seed + att * 7_777_777);
      proposals.push({
        doc: xdoc, source: "crossover", parentIds: [a.id, b.id],
        mechanism: "crossover", parentComposite: Math.max(a.composite, b.composite),
        expectedComposite: ledgerMean("crossover") || Math.max(a.composite, b.composite) * 0.9, wild: false,
      });
    } else {
      const p = pickParent();
      // bandit recipe: deliberate wild pick for the quota, else Thompson sample
      let forcedOp: MutationOp | "" = "";
      let wild = false;
      if (recipeArms.length && wildUsed < wildQuota && banditRng() < 0.34) {
        const anti = antiThompsonPick(recipeArms);
        forcedOp = (anti.replace("gp-op:", "") as MutationOp);
        wild = true; wildUsed++;
      } else if (recipeArms.length) {
        const pick = thompsonPick(recipeArms, banditRng, epsilon);
        if (pick.key) forcedOp = pick.key.replace("gp-op:", "") as MutationOp;
        wild = pick.wild;
      }
      let child = mutateStrategy(p.doc, seed, p.hint, { forcedOp });
      for (let att = 1; att <= 3 && !(await isNovel(child.doc)); att++) child = mutateStrategy(p.doc, seed + att * 7_777_777, p.hint, { forcedOp });
      const { doc, mutation } = child;
      const mechanism = recipeOf(mutation.startsWith("repair_") ? "repair" : "mutation", mutation);
      const expected = (ledgerMean(mechanism) || p.composite * 0.9);
      proposals.push({
        doc, source: mutation.startsWith("repair_") ? "repair" : "mutation", parentIds: [p.id],
        mechanism, parentComposite: p.composite, expectedComposite: expected, wild,
      });
    }
    summary.gp++;
  }

  const freshN = Math.round((parents.length === 0 ? cfg.evo.batchGp + cfg.evo.batchFresh : cfg.evo.batchFresh) * scale);
  const mechFirst = cfg.generation.mechanismFirst === true;
  for (let i = 0; i < freshN; i++) {
    if (mechFirst) {
      // MECHANISM-FIRST: instantiate/vary/combine a coherent template (the rebuilt
      // quant-style discovery). mechanism key carries the template for attribution.
      const { doc, mechanism } = mechanismFirstStrategy(seedBase + 100_000 + i, 0.15, cfg.toolkit?.enabled ? (cfg.toolkit.composeShare ?? 0.2) : 0);
      proposals.push({ doc, source: "gp", mechanism, expectedComposite: globalMean, wild: false });
    } else {
      proposals.push({ doc: randomStrategy(seedBase + 100_000 + i), source: "gp", mechanism: "fresh", expectedComposite: globalMean, wild: false });
    }
    summary.fresh++;
  }
  if (mechFirst) log(`mechanism-first lane ON (templates: ${mechanismKeys().join(", ")})`);
}
