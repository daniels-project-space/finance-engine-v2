// LLM ideation layer.
//
// AUTH POLICY (hard rule): Daniel chooses Codex or Claude, and ideation runs
// through that provider's owner-authenticated subscription CLI. Platform API
// keys are explicitly scrubbed; a selected subscription never silently falls
// back to billed API credits.
//
// Both producers yield StrategyDoc proposals validated by the DSL before they
// touch the pipeline. Budget is the caller's job via the Convex counters; the
// subscription CLI is flat-rate, so its USD "cost" is a logged metric, not a
// charge.
//
// Implementation lives in ./ideation/*; this file preserves the historical import path.

export type { LlmProposal, LlmUsage, AgentProvider } from "./ideation/types";
export { CODEX_EVOLUTION_MODEL } from "./ideation/types";
export { DSL_GUIDE } from "./ideation/guide";
export { buildPrompt, buildPremiumPrompt } from "./ideation/prompts";
export { parseAnchoredProposals, parseProposals } from "./ideation/parse";
export { runClaudeCli } from "./ideation/claude";
export { runCodexCli } from "./ideation/codex";
export {
  proposeWithCodexCli,
  proposeWithClaudeCli,
  proposeWithDeepSeek,
  propose,
} from "./ideation/propose";
