
import { mulberry32 } from "../stats";
import { validateStrategy } from "../dsl";
import { instantiateMechanism, combineMechanisms, MECHANISMS } from "../mechanisms";
import { composeFromToolkit } from "../toolkit";
import type { Expr, ParamSpec, StrategyDoc } from "../types";
import { genTrigger, genFilter, genExit } from "./grammar";
import { complexityOf, invertBool, capParams, foldMissingParams } from "./params";

/**
 * MECHANISM-FIRST generation (the rebuilt discovery approach). Reasons top-down:
 * pick a coherent, economically-grounded MECHANISM template, instantiate it with
 * sampled params, sometimes combine two via a regime switch. A SMALL share stays
 * free-form GP for exploration. Simplicity is the bias — templates are 1-4 params,
 * and we reject anything that drifts above a tight node/param cap. Returns the
 * mechanism key for bandit/ledger attribution. This is how Daniel (and quants)
 * build strategies — vs the old bottom-up random-tree salads.
 */
export function mechanismFirstStrategy(seed: number, freeFormShare = 0.15, toolkitShare = 0): { doc: StrategyDoc; mechanism: string } {
  const rng = mulberry32(seed);
  for (let attempt = 0; attempt < 6; attempt++) {
    let r: { doc: StrategyDoc; mechanism: string };
    const roll = rng();
    if (roll < freeFormShare) {
      // small free-form exploration share (the old GP), but still simplicity-checked
      r = { doc: randomStrategy(seed + attempt * 13 + 1), mechanism: "fresh_freeform" };
    } else if (roll < freeFormShare + toolkitShare) {
      // TOOLKIT compose: a strategy built ENTIRELY from proven blocks (base + gates)
      const t = composeFromToolkit(seed + attempt * 31 + 7);
      r = { doc: t.doc, mechanism: `toolkit:${t.macros.join("+")}` };
    } else if (roll < freeFormShare + toolkitShare + 0.18) {
      r = combineMechanisms(rng);                   // regime-switch combination
    } else {
      r = instantiateMechanism(rng);                // the bulk: instantiate a template
    }
    if (validateStrategy(r.doc).length > 0) continue;
    const cx = complexityOf(r.doc);
    // SIMPLICITY GATE: mechanism templates are simple; reject any drift (free-form
    // can produce bloat). Daniel's winner was 2 rules — keep generation lean.
    if (cx.nodes <= 26 && cx.params <= 5) return r;
  }
  // fallback: a guaranteed-simple template instance
  return instantiateMechanism(mulberry32(seed + 99));
}

/** keys of the mechanism library (for ideation context + reporting). */
export function mechanismKeys(): string[] { return MECHANISMS.map((m) => m.key); }

export function randomStrategy(seed: number): StrategyDoc {
  const rng = mulberry32(seed);
  const params: Record<string, ParamSpec> = {};
  const trigger = genTrigger(rng, params);
  const entry: Expr = rng() < 0.6 ? { op: "and", a: genFilter(rng, params), b: trigger } : trigger;
  const exit = genExit(rng, params, entry);
  const useShort = rng() < 0.5; // EMPHASIZED: ~half of fresh GP strategies are short-capable, so the tournament genuinely hunts the short space (squeeze cost is now priced in the backtester)
  const tfRoll = rng();
  const doc: StrategyDoc = {
    name: `gp_${seed.toString(36)}`,
    hypothesis: "GP-sampled: composition of trend/momentum/vol primitives; survives only if the gauntlet proves temporal structure.",
    tf: tfRoll < 0.5 ? "1h" : tfRoll < 0.85 ? "4h" : "1d",
    longEntry: entry,
    longExit: exit,
    shortEntry: useShort ? invertBool(entry) : undefined,
    shortExit: useShort ? invertBool(exit) : undefined,
    params: capParams(params),
    risk: {
      stopAtrMult: (useShort || rng() < 0.7) ? Number((1.5 + rng() * 2.5).toFixed(1)) : undefined, // short-capable strategies almost always carry an ATR stop (the thing that lets a short survive a squeeze)
      trailAtrMult: rng() < 0.4 ? Number((2 + rng() * 3).toFixed(1)) : undefined,
      // PROFIT trailing stop (let winners run, lock in profit): activate +10..40%,
      // trail 3..12% below the peak. ~30% of fresh strategies carry one.
      ...(rng() < 0.3 ? { trailActivate: Number((0.1 + rng() * 0.3).toFixed(2)), trailOffset: Number((0.03 + rng() * 0.09).toFixed(2)) } : {}),
      volTargetAnnual: Number((0.15 + rng() * 0.45).toFixed(2)), // leverage appetite is part of the genome
      maxLeverage: Number((1 + rng() * 3).toFixed(1)),
    },
  };
  return foldMissingParams(doc, params);
}
