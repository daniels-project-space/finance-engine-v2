
import type { StrategyDoc } from "../types";

export interface LlmProposal {
  doc: StrategyDoc;
  rationale: string;
}

export interface LlmUsage {
  provider: "anthropic-cli" | "codex-cli" | "openrouter";
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

// How long to allow the (Opus) CLI call to run. Opus on a 1M-context ideation
// prompt at default effort can take minutes — generous so latency never aborts
// a valid call. Override with EVOLUTION_LLM_TIMEOUT_MS.
export const CLI_TIMEOUT_MS = Number(process.env.EVOLUTION_LLM_TIMEOUT_MS ?? 12 * 60 * 1000);
export type AgentProvider = "codex" | "claude";
export const CODEX_EVOLUTION_MODEL = process.env.EVOLUTION_CODEX_MODEL ?? "gpt-5.6-sol";
export const CODEX_REASONING_EFFORT = process.env.EVOLUTION_CODEX_EFFORT ?? "high";
