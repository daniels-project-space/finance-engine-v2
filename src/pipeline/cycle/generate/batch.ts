import type { ConvexHttpClient } from "convex/browser";
import { api } from "../../../../convex/_generated/api";
import { todayKey, type AppConfig } from "../../../lib/appConfig";
import { setIcBias } from "../../../engine/evolve";
import { icFamilyWeights, icRankingText, type IcRankedRow } from "../../../engine/signals";
import { setRiskObjective, setMonteCarlo } from "../../../engine/gauntlet";
import { type AgentProvider } from "../../../engine/llm";
import type { Log } from "../types";
import type { GenSummary, Proposal } from "./types";
import { loadBreedState } from "./parents";
import { proposeLibraryAndGp } from "./gp-lane";
import { proposeSleeves } from "./sleeves";
import { proposeLlm } from "./llm-lane";
import { registerProposals } from "./register";

export type { GenSummary };

// ---------------------------------------------------------------- generation
export async function generateBatch(cx: ConvexHttpClient, cfg: AppConfig, log: Log, scale = 1): Promise<GenSummary> {
  const summary: GenSummary = { gp: 0, fresh: 0, llm: 0, duplicates: 0, queued: 0, llmSkipped: "", ids: [] };

  const todayCount = await cx.query(api.pipeline.getCounter, { key: todayKey("candidates") });
  if (todayCount >= cfg.evo.maxCandidatesPerDay) { summary.llmSkipped = "daily candidate cap"; return summary; }
  const agentProvider = await cx.query(api.pipeline.getAgentProvider, {}) as AgentProvider;
  log(`agent intelligence: ${agentProvider} subscription`);

  // CAPABILITY #4: arm the risk-managed ranking objective for the generation pass
  // too, so the iterate lineage's best-of-lineage pick (lineageScore -> composite)
  // also prefers lower-drawdown fixes. Flag-gated + reversible; no-op when off.
  setRiskObjective(cfg.riskObjective);
  setMonteCarlo(cfg.montecarlo); // non-binding Monte-Carlo diagnostic (no-op unless enabled)

  // CALIBRATION PASS: IC-steered generation. Read the persisted signal-IC report
  // once per batch; bias the GP grammar sampler toward high-IC crypto-leaf
  // families and build the ranking text for the LLM prompt. Cold-start safe — no
  // report (or icSteering off) leaves the bias null (uniform) and the text empty.
  let icRanking = "";
  try {
    if (cfg.icSteering) {
      const report = await cx.query(api.signalIc.get, {}) as { ranked?: IcRankedRow[] } | null;
      const ranked = report?.ranked;
      setIcBias(icFamilyWeights(ranked));
      icRanking = icRankingText(ranked);
      if (icRanking) log(`IC-steering ON: ${ranked?.length ?? 0} ranked signals; GP+LLM prefer high-IC inputs`);
      else log(`IC-steering ON but no usable report yet — uniform sampling (cold start)`);
    } else {
      setIcBias(null);
    }
  } catch (e) { setIcBias(null); log(`IC-steering skipped: ${e instanceof Error ? e.message.slice(0, 80) : e}`); }

  const state = await loadBreedState(cx, cfg);
  const proposals: Proposal[] = [];
  await proposeLibraryAndGp(cx, cfg, log, scale, state, proposals, summary);
  await proposeSleeves(cx, cfg, log, scale, state, proposals, summary);
  await proposeLlm(cx, cfg, log, agentProvider, icRanking, state, proposals, summary);
  await registerProposals(cx, log, proposals, summary);
  return summary;
}
