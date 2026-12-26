
import { PREMIUM_FAMILIES } from "../premia";

export const PROPOSAL_SCHEMA = {
  type: "object",
  properties: {
    proposals: {
      type: "array",
      items: {
        type: "object",
        properties: {
          rationale: { type: "string" },
          strategy: { type: "object", additionalProperties: true },
        },
        required: ["rationale", "strategy"],
        additionalProperties: false,
      },
    },
  },
  required: ["proposals"],
  additionalProperties: false,
} as const;
// ----------------------------------------- WAVE-3b: premium-anchored prompt
// Behind the DEFAULT-FALSE `premiumAnchoredGen` flag (checked by the caller).
// Forces economically-grounded generation: the model must FIRST pick a target
// risk-premium family, state its mechanism + a falsifiable hypothesis, then
// build a strategy that harvests THAT premium with the relevant signals. The
// parser (parseAnchoredProposals) rejects any proposal lacking a stated
// mechanism, so vibes-only ideas never enter the pipeline on this path.
export const ANCHORED_SCHEMA = {
  type: "object",
  properties: {
    proposals: {
      type: "array",
      items: {
        type: "object",
        properties: {
          premium: { type: "string", enum: PREMIUM_FAMILIES },
          mechanism: { type: "string" },   // WHO pays / WHAT friction — REQUIRED
          hypothesis: { type: "string" },  // falsifiable: what would prove it wrong
          rationale: { type: "string" },
          strategy: { type: "object", additionalProperties: true },
        },
        required: ["premium", "mechanism", "hypothesis", "strategy"],
        additionalProperties: false,
      },
    },
  },
  required: ["proposals"],
  additionalProperties: false,
} as const;
