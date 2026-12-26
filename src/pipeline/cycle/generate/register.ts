import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import type { Id } from "../../../../convex/_generated/dataModel";
import { todayKey } from "../../../lib/appConfig";
import { canonicalHash, familyHash, validateStrategy } from "../../../engine/dsl";
import { isCombination } from "../../../engine/combination";
import { validateCombination, combinationHash, combinationFamilyHash } from "../../../engine/combinationGen";
import { isXSection } from "../../../engine/xsection";
import { validateXSection, xsectionHash, xsectionFamilyHash } from "../../../engine/xsectionGen";
import { isIvSleeve } from "../../../engine/ivsleeve";
import { validateIvSleeve, ivSleeveHash, ivSleeveFamilyHash } from "../../../engine/ivsleeveGen";
import { isOcSleeve } from "../../../engine/onchainsleeve";
import { validateOcSleeve, ocSleeveHash, ocSleeveFamilyHash } from "../../../engine/onchainsleeveGen";
import { isTrendBeta } from "../../../engine/trendbeta";
import { validateTrendBeta, trendBetaHash, trendBetaFamilyHash } from "../../../engine/trendbetaGen";
import { premiumOf } from "../../../engine/premia";
import type { StrategyDoc } from "../../../engine/types";
import type { Log } from "../types";
import type { GenSummary, Proposal } from "./types";

export async function registerProposals(
  cx: ConvexHttpClient, log: Log, proposals: Proposal[], summary: GenSummary,
): Promise<void> {
  // validate, dedupe, register
  for (const p of proposals) {
    // CROSS-SECTIONAL / IV docs use their own validate/hash/family (not StrategyDoc).
    let hash: string, fam: string, premium: string | undefined;
    if (isXSection(p.doc)) {
      if (validateXSection(p.doc).length > 0) continue;
      hash = xsectionHash(p.doc); fam = xsectionFamilyHash(p.doc); premium = "xsection";
    } else if (isIvSleeve(p.doc)) {
      if (validateIvSleeve(p.doc).length > 0) continue;
      hash = ivSleeveHash(p.doc); fam = ivSleeveFamilyHash(p.doc); premium = "ivsleeve";
    } else if (isOcSleeve(p.doc)) {
      if (validateOcSleeve(p.doc).length > 0) continue;
      hash = ocSleeveHash(p.doc); fam = ocSleeveFamilyHash(p.doc); premium = "onchain";
    } else if (isTrendBeta(p.doc)) {
      if (validateTrendBeta(p.doc).length > 0) continue;
      hash = trendBetaHash(p.doc); fam = trendBetaFamilyHash(p.doc); premium = "trendbeta";
    } else if (isCombination(p.doc)) {
      if (validateCombination(p.doc).length > 0) continue;
      hash = combinationHash(p.doc); fam = combinationFamilyHash(p.doc); premium = "combination";
    } else {
      const sdoc = p.doc as StrategyDoc;
      if (validateStrategy(sdoc).length > 0) continue;
      hash = canonicalHash(sdoc); fam = familyHash(sdoc);
      try { premium = premiumOf(sdoc); } catch { premium = undefined; }
    }
    if (await cx.query(api.candidates.hashExists, { hash })) { summary.duplicates++; continue; }
    const famCount = await cx.query(api.candidates.familySeenCount, { familyHash: fam });
    if (famCount >= 10) { summary.duplicates++; continue; }
    const mechanism = p.mechanism ?? "fresh";
    const { id, duplicate } = await cx.mutation(api.candidates.create, {
      name: p.doc.name, source: p.source, parentIds: p.parentIds,
      dsl: JSON.stringify(p.doc), hash, familyHash: fam, hypothesis: p.doc.hypothesis, mechanism, premium,
    });
    if (duplicate) { summary.duplicates++; continue; }
    await cx.mutation(api.candidates.updateStage, { id, stage: "queued" });
    // provenance + ledger attempt bump (the bandit's prior). Best-effort: a
    // ledger hiccup must never break candidate generation.
    try {
      await cx.mutation(api.ledger.recordProvenance, {
        candidateId: id as Id<"candidates">, mechanism, family: fam,
        parentComposite: p.parentComposite, expectedComposite: p.expectedComposite, wild: !!p.wild,
      });
    } catch (e) { log(`ledger provenance skipped: ${e instanceof Error ? e.message.slice(0, 80) : e}`); }
    await cx.mutation(api.pipeline.bumpCounter, { key: todayKey("candidates"), by: 1 });
    summary.ids.push(id as unknown as string);
    summary.queued++;
  }
}
