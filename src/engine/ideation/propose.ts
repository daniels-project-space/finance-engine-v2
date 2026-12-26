
import { EVOLUTION_MODEL, priceFor } from "../model";
import type { AgentProvider, LlmProposal, LlmUsage } from "./types";
import { CODEX_EVOLUTION_MODEL } from "./types";
import { buildPrompt, buildPremiumPrompt } from "./prompts";
import { parseAnchoredProposals, parseProposals } from "./parse";
import { PROPOSAL_SCHEMA, ANCHORED_SCHEMA } from "./schema";
import { runClaudeCli } from "./claude";
import { runCodexCli } from "./codex";

export async function proposeWithCodexCli(
  lessons: string[],
  marketNotes: string,
  championSummary: string,
  nProposals = 4,
  model = CODEX_EVOLUTION_MODEL,
  anchored = false,
  icRanking = "",
): Promise<{ proposals: LlmProposal[]; usage: LlmUsage }> {
  const prompt = anchored
    ? `${buildPremiumPrompt(lessons, marketNotes, nProposals, championSummary, icRanking)}\n\nOutput ONLY a JSON object {"proposals":[{"premium":str,"mechanism":str,"hypothesis":str,"rationale":str,"strategy":{...}}]} that conforms to this schema: ${JSON.stringify(ANCHORED_SCHEMA)}. No prose, no markdown fences.`
    : `${buildPrompt(lessons, marketNotes, nProposals, championSummary, icRanking)}\n\nOutput ONLY a JSON object {"proposals":[{"rationale":str,"strategy":{...}}]} that conforms to this schema: ${JSON.stringify(PROPOSAL_SCHEMA)}. No prose, no markdown fences.`;
  const { text, inputTokens, outputTokens } = await runCodexCli(prompt, model);
  return {
    proposals: anchored ? parseAnchoredProposals(text) : parseProposals(text),
    usage: { provider: "codex-cli", model, inputTokens, outputTokens, costUsd: 0 },
  };
}

/** Anthropic ideation via the subscription Claude Code CLI (NO API key). */
export async function proposeWithClaudeCli(
  lessons: string[],
  marketNotes: string,
  championSummary: string,
  nProposals = 4,
  model = EVOLUTION_MODEL,
  anchored = false,
  icRanking = "",
): Promise<{ proposals: LlmProposal[]; usage: LlmUsage }> {
  const prompt = anchored
    ? `${buildPremiumPrompt(lessons, marketNotes, nProposals, championSummary, icRanking)}

Output ONLY a JSON object {"proposals":[{"premium":str,"mechanism":str,"hypothesis":str,"rationale":str,"strategy":{...}}]} that conforms to this schema: ${JSON.stringify(ANCHORED_SCHEMA)}. No prose, no markdown fences.`
    : `${buildPrompt(lessons, marketNotes, nProposals, championSummary, icRanking)}

Output ONLY a JSON object {"proposals":[{"rationale":str,"strategy":{...}}]} that conforms to this schema: ${JSON.stringify(PROPOSAL_SCHEMA)}. No prose, no markdown fences.`;
  const { text, inputTokens, outputTokens } = await runClaudeCli(prompt, model);
  const price = priceFor(model);
  return {
    proposals: anchored ? parseAnchoredProposals(text) : parseProposals(text),
    usage: {
      provider: "anthropic-cli", model,
      inputTokens, outputTokens,
      // Metric only — the subscription CLI is flat-rate, not billed per token.
      costUsd: (inputTokens * price.in + outputTokens * price.out) / 1_000_000,
    },
  };
}

export async function proposeWithDeepSeek(
  apiKey: string,
  lessons: string[],
  marketNotes: string,
  championSummary: string,
  nProposals = 4,
  anchored = false,
  icRanking = "",
): Promise<{ proposals: LlmProposal[]; usage: LlmUsage }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 150_000); // ideation must never block the GP flywheel
  const resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    signal: ctrl.signal,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "deepseek/deepseek-chat",
      // prefer first-party hosts; fall back to whatever is live (every proposal
      // is schema-validated downstream, so a corrupt-JSON host just yields 0)
      provider: { order: ["deepseek", "alibaba", "deepinfra", "novita"], allow_fallbacks: true },
      max_tokens: 6000,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: anchored
          ? "Output ONLY a JSON object {\"proposals\":[{\"premium\":str,\"mechanism\":str,\"hypothesis\":str,\"rationale\":str,\"strategy\":{...}}]}. No prose."
          : "Output ONLY a JSON object {\"proposals\":[{\"rationale\":str,\"strategy\":{...}}]}. No prose." },
        { role: "user", content: anchored
          ? buildPremiumPrompt(lessons, marketNotes, nProposals, championSummary, icRanking)
          : buildPrompt(lessons, marketNotes, nProposals, championSummary, icRanking) },
      ],
    }),
  });
  clearTimeout(timer);
  if (!resp.ok) throw new Error(`openrouter ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const data = await resp.json() as { choices: { message: { content: string } }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
  const text = data.choices?.[0]?.message?.content ?? "";
  return {
    proposals: anchored ? parseAnchoredProposals(text) : parseProposals(text),
    usage: {
      provider: "openrouter", model: "deepseek/deepseek-chat",
      inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0,
      costUsd: ((data.usage?.prompt_tokens ?? 0) * 0.3 + (data.usage?.completion_tokens ?? 0) * 1.2) / 1_000_000,
    },
  };
}

/** Run the explicitly selected subscription provider. No paid API fallback. */
export async function propose(
  _keys: { openrouter?: string },
  budgetLeftUsd: number,
  lessons: string[],
  marketNotes: string,
  championSummary: string,
  nProposals = 4,
  opts?: { allowClaudeCli?: boolean; model?: string; anchored?: boolean; icRanking?: string; provider?: AgentProvider },
): Promise<{ proposals: LlmProposal[]; usage: LlmUsage } | { proposals: []; usage: null; skipped: string }> {
  const allowCli = opts?.allowClaudeCli ?? (process.env.EVOLUTION_DISABLE_CLI !== "1");
  const anchored = opts?.anchored ?? false; // DEFAULT FALSE: legacy prompt unless caller opts in
  const icRanking = opts?.icRanking ?? "";  // CALIBRATION PASS: IC-steered prompt (cold-start safe)
  const provider = opts?.provider ?? "codex";
  if (!allowCli || budgetLeftUsd <= -1) {
    return { proposals: [], usage: null, skipped: `${provider} subscription CLI disabled` };
  }
  try {
    return provider === "codex"
      ? await proposeWithCodexCli(lessons, marketNotes, championSummary, nProposals, CODEX_EVOLUTION_MODEL, anchored, icRanking)
      : await proposeWithClaudeCli(lessons, marketNotes, championSummary, nProposals, opts?.model ?? EVOLUTION_MODEL, anchored, icRanking);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`${provider} subscription ideation failed: ${message.slice(0, 200)}`);
    return { proposals: [], usage: null, skipped: `${provider} subscription unavailable: ${message.slice(0, 120)}` };
  }
}
