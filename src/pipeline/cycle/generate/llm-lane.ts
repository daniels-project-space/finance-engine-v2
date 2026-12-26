import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import { todayKey, type AppConfig } from "../../../lib/appConfig";
import { propose, type AgentProvider } from "../../../engine/llm";
import type { Log } from "../types";
import { iterateLineage } from "../iterate";
import type { BreedState, GenSummary, Proposal } from "./types";

export async function proposeLlm(
  cx: ConvexHttpClient, cfg: AppConfig, log: Log,
  agentProvider: AgentProvider, icRanking: string,
  state: BreedState, proposals: Proposal[], summary: GenSummary,
): Promise<void> {
  const { champion, globalMean } = state;
  const spentCents = await cx.query(api.pipeline.getCounter, { key: todayKey("llm_usd_cents") });
  const budgetLeft = cfg.llmDailyBudgetUsd - spentCents / 100;
  const allowCli = process.env.EVOLUTION_DISABLE_CLI !== "1";
  if (budgetLeft > 0.05 || allowCli) {
    const lessons = (await cx.query(api.pipeline.recentLessons, { limit: 25 })).map((l) => l.text);
    const championSummary = champion
      ? `"${champion.name}" composite=${champion.composite?.toFixed(2)} hypothesis: ${champion.hypothesis}`
      : "none yet";
    const result = await propose(
      { openrouter: process.env.OPENROUTER_API_KEY },
      budgetLeft, lessons, "", championSummary, cfg.evo.batchLlm,
      // WAVE-3b: premium-anchored prompt behind the DEFAULT-FALSE flag.
      { allowClaudeCli: allowCli, anchored: cfg.generation.premiumAnchoredGen, icRanking, provider: agentProvider },
    );
    if ("skipped" in result) summary.llmSkipped = result.skipped;
    else {
      // subscription CLI is flat-rate: only the (billed) OpenRouter fallback
      // should consume the USD budget counter.
      if (result.usage.provider === "openrouter") {
        await cx.mutation(api.pipeline.bumpCounter, { key: todayKey("llm_usd_cents"), by: Math.ceil(result.usage.costUsd * 100) });
      }
      for (const p of result.proposals) {
        p.doc.hypothesis = `${p.doc.hypothesis} [LLM: ${result.usage.model}] ${p.rationale.slice(0, 100)}`;
        proposals.push({ doc: p.doc, source: "llm", mechanism: "llm", expectedComposite: globalMean, wild: false });
        summary.llm++;
      }
      log(`LLM ${result.usage.provider}/${result.usage.model}: ${result.proposals.length} proposals (metric $${result.usage.costUsd.toFixed(3)})`);

      // ---- ITERATION LOOP (propose -> diagnose -> fix, Daniel-style) ----------
      // When enabled, take the first LLM proposal(s) and ITERATE on their OWN
      // gauntlet failures for K rounds, keeping the best of each lineage. The winner
      // is added as one `iterated` proposal (persisted + re-gauntleted normally) so
      // the bandit/ledger learns whether iteration produces survivors. Flag-gated,
      // budget-capped; the gauntlet math is untouched (gauntletDsl reuses runGauntlet).
      if (cfg.iterate?.enabled && allowCli && result.proposals.length) {
        const sealTsIter = Date.parse(cfg.sealDate);
        const maxRounds = Math.max(1, Math.min(6, cfg.iterate.maxRounds ?? 3));
        const nLineages = Math.max(1, Math.min(cfg.iterate.lineagesPerCycle ?? 1, result.proposals.length));
        const tokenBudget = cfg.iterate.tokenBudget ?? 300_000;
        for (let li = 0; li < nLineages; li++) {
          try {
            const seedDoc = result.proposals[li].doc;
            log(`iterate: lineage ${li + 1}/${nLineages} from "${seedDoc.name}" (≤${maxRounds} rounds)`);
            const it = await iterateLineage(cx, seedDoc, cfg, sealTsIter, log, { maxRounds, tokenBudget, provider: agentProvider });
            if (it && it.rounds > 1) {
              it.bestDoc.hypothesis = `${it.bestDoc.hypothesis} [iterated ${it.rounds}r, ${it.improved ? "improved" : "explored"}]`;
              proposals.push({ doc: it.bestDoc, source: "llm", mechanism: "iterated", expectedComposite: globalMean, wild: false });
              summary.llm++;
              log(`iterate: lineage done — ${it.rounds} rounds, best ${it.bestReport.passed ? "PASSED" : "died " + it.bestReport.failedStage} (OOS ${(it.bestReport.metrics.wfPooledSharpe ?? 0).toFixed(2)}), ${it.improved ? "IMPROVED over round 1" : "no improvement"}, ~${it.tokensIn + it.tokensOut} tokens`);
            }
          } catch (e) { log(`iterate lineage ${li + 1} skipped: ${e instanceof Error ? e.message.slice(0, 100) : e}`); }
        }
      }
    }
  } else summary.llmSkipped = "daily budget exhausted";
}
