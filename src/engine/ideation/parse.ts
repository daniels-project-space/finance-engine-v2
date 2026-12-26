
import { validateStrategy } from "../dsl";
import type { StrategyDoc } from "../types";
import type { LlmProposal } from "./types";

const GENERIC_MECHANISM = /^(it should work|momentum|trend|mean reversion|edge|profit|alpha|vibes|n\/?a|none|tbd)\.?$/i;

/**
 * Parse premium-anchored proposals. Stricter than parseProposals: every proposal
 * MUST carry a non-trivial `mechanism` string (>= ~20 chars, not a generic
 * placeholder) AND a `premium` family, else it is dropped. The stated mechanism +
 * hypothesis are folded into the StrategyDoc.hypothesis so downstream lessons and
 * the dashboard keep the economic reasoning. Returns the same LlmProposal shape.
 */
export function parseAnchoredProposals(raw: string): (LlmProposal & { premium?: string })[] {
  let parsed: unknown;
  const cleaned = raw.replace(/```json\s*/g, "").replace(/```/g, "");
  try { parsed = JSON.parse(cleaned); } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (!m) return [];
    try { parsed = JSON.parse(m[0]); } catch { return []; }
  }
  const env = parsed as { proposals?: unknown[] };
  const arr = env?.proposals ?? (Array.isArray(parsed) ? parsed : undefined);
  if (!Array.isArray(arr)) return [];
  const out: (LlmProposal & { premium?: string })[] = [];
  for (const item of arr) {
    const it = item as { premium?: string; mechanism?: string; hypothesis?: string; rationale?: string; strategy?: StrategyDoc };
    const mechanism = (it?.mechanism ?? "").trim();
    // REJECT no-mechanism / placeholder-mechanism proposals — the whole point of
    // the anchored path is that the edge is economically stated.
    if (mechanism.length < 20 || GENERIC_MECHANISM.test(mechanism)) continue;
    const doc = it?.strategy as StrategyDoc | undefined;
    if (!doc) continue;
    doc.risk = doc.risk ?? { volTargetAnnual: 0.25, maxLeverage: 2 };
    doc.risk.volTargetAnnual = Math.min(Math.max(doc.risk.volTargetAnnual || 0.25, 0.1), 0.6);
    doc.risk.maxLeverage = Math.min(doc.risk.maxLeverage || 2, 4);
    if (doc.tf !== undefined && !["1h", "4h", "1d"].includes(doc.tf)) delete (doc as { tf?: string }).tf;
    doc.params = doc.params ?? {};
    // fold the stated mechanism + hypothesis into the doc hypothesis so the DSL's
    // own "hypothesis required" check passes and the reasoning survives downstream.
    const stated = `[${it.premium ?? "premium"}] ${mechanism}${it.hypothesis ? ` | falsifiable: ${it.hypothesis}` : ""}`;
    doc.hypothesis = doc.hypothesis && doc.hypothesis.length >= 10 ? `${doc.hypothesis} — ${stated}` : stated;
    if (validateStrategy(doc).length === 0) out.push({ doc, rationale: it.rationale ?? mechanism, premium: it.premium });
  }
  return out;
}

export function parseProposals(raw: string): LlmProposal[] {
  let parsed: unknown;
  const cleaned = raw.replace(/```json\s*/g, "").replace(/```/g, "");
  try { parsed = JSON.parse(cleaned); } catch {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (!m) return [];
    try { parsed = JSON.parse(m[0]); } catch { return []; }
  }
  // accept several reasonable envelopes: {proposals:[{rationale,strategy}]},
  // {strategies:[StrategyDoc]}, or a bare top-level array of either shape
  const env = parsed as { proposals?: unknown[]; strategies?: unknown[] };
  const arr = env?.proposals ?? env?.strategies ?? (Array.isArray(parsed) ? parsed : undefined);
  if (!Array.isArray(arr)) return [];
  const out: LlmProposal[] = [];
  for (const item of arr) {
    const it = item as { rationale?: string; strategy?: StrategyDoc } & Partial<StrategyDoc>;
    const doc = (it?.strategy ?? (it?.longEntry ? (it as unknown as StrategyDoc) : undefined)) as StrategyDoc | undefined;
    if (!doc) continue;
    doc.risk = doc.risk ?? { volTargetAnnual: 0.25, maxLeverage: 2 };
    doc.risk.volTargetAnnual = Math.min(Math.max(doc.risk.volTargetAnnual || 0.25, 0.1), 0.6);
    doc.risk.maxLeverage = Math.min(doc.risk.maxLeverage || 2, 4);
    if (doc.tf !== undefined && !["1h", "4h", "1d"].includes(doc.tf)) delete (doc as { tf?: string }).tf;
    doc.params = doc.params ?? {};
    if (validateStrategy(doc).length === 0) out.push({ doc, rationale: it.rationale ?? "" });
  }
  return out;
}
