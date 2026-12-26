
import { mulberry32 } from "../stats";
import { validateStrategy } from "../dsl";
import { pickGateMacro } from "../toolkit";
import type { Expr, StrategyDoc } from "../types";
import { pick, freshParam, type Rng } from "./rng";
import { genFilter, genExit } from "./grammar";
import { clone, invertBool, capParams, foldMissingParams, type AnyNode } from "./params";

// ---------- mutation ----------
export function collectNodes(e: Expr, out: AnyNode[] = []): AnyNode[] {
  const n = e as unknown as AnyNode;
  out.push(n);
  for (const k of ["src", "a", "b"]) if (n[k]) collectNodes(n[k] as Expr, out);
  return out;
}

const OP_SWAPS: Record<string, string[]> = {
  ema: ["sma", "wma"], sma: ["ema", "wma"], wma: ["ema", "sma"],
  gt: ["lt"], lt: ["gt"],
  crossover: ["crossunder"], crossunder: ["crossover"],
  highest: ["lowest"], lowest: ["highest"],
  zscore: ["pctrank"], pctrank: ["zscore"],
  add: ["sub"], sub: ["add"], min2: ["max2"], max2: ["min2"],
};

/** Steer the operator distribution by the parent's cause of death. */
export type MutationHint = "risk" | "consistency" | "generalize" | "sharpe" | undefined;

// The base mutation-operator families the bandit chooses among. Keys match the
// "gp-op:<op>" recipe keys in the knowledge ledger (without the prefix here).
export const MUTATION_OPS = [
  "op_swap", "param_shift", "add_filter", "remove_filter", "new_exit", "toggle_shorts", "risk_overlay", "graft_macro",
] as const;
export type MutationOp = typeof MUTATION_OPS[number];

// Map a chosen operator family onto a `kind` value in the legacy threshold
// ladder, so the existing branch logic runs unchanged. graft_macro is handled by
// its own isolated branch (it bypasses this ladder), so its value here is unused.
const OP_KIND: Record<MutationOp, number> = {
  op_swap: 0.1, param_shift: 0.3, add_filter: 0.47, remove_filter: 0.6, new_exit: 0.72, toggle_shorts: 0.83, risk_overlay: 0.95, graft_macro: 0.5,
};

export interface BanditOpts {
  /** chosen operator family (recipe), or "" to use the legacy uniform ladder */
  forcedOp?: MutationOp | "";
}

/** Map a mutation string (returned by mutateStrategy) onto its recipe key for ledger attribution. */
export function recipeOf(source: string, mutation?: string): string {
  if (source === "crossover") return "crossover";
  if (source === "gp") return "fresh";
  if (source === "llm") return "llm";
  if (source === "seed") return "seed";
  if (source === "imported") return "imported";
  const m = mutation ?? "";
  if (m.startsWith("repair_")) return `gp-op:${m.split(":")[0]}`;        // repair_tighten_stop, repair_slow:p2 -> gp-op:repair_*
  if (m.startsWith("op_swap")) return "gp-op:op_swap";
  if (m.startsWith("param_shift")) return "gp-op:param_shift";
  if (m === "add_filter") return "gp-op:add_filter";
  if (m.startsWith("graft_macro")) return "gp-op:graft_macro";
  if (m === "chop_gate") return "gp-op:chop_gate";
  if (m === "remove_filter") return "gp-op:remove_filter";
  if (m === "new_exit") return "gp-op:new_exit";
  if (m === "drop_shorts" || m === "add_shorts") return "gp-op:toggle_shorts";
  if (m.endsWith("profit_trail")) return "gp-op:profit_trail";
  if (m.startsWith("toggle_") || m.startsWith("leverage_") || m.startsWith("tf_shift")) return "gp-op:risk_overlay";
  return "gp-op:other";
}

// A breedable DSL parent must have the standard expression-graph shape. Sleeve
// families (kind: xsection/trendbeta/iv/oc/core4) have no longEntry/params and must
// never enter the GP crossover/mutate path — guarding here prevents the crash even
// if one slips past the pipeline's parent filter.
export function isBreedable(d: StrategyDoc | undefined | null): d is StrategyDoc {
  return !!d && (d as { kind?: string }).kind == null && d.longEntry != null && d.longExit != null && d.params != null && typeof d.params === "object";
}

export function mutateStrategy(parent: StrategyDoc, seed: number, hint?: MutationHint, bandit?: BanditOpts): { doc: StrategyDoc; mutation: string } {
  const rng = mulberry32(seed);
  // non-DSL sleeve docs (kind: xsection/trendbeta/iv/oc/core4) have no DSL expr
  // graph or params and cannot be mutated by the GP operators — return as-is rather
  // than throwing on undefined longEntry/params downstream.
  if (!isBreedable(parent)) return { doc: clone(parent), mutation: "noop" };
  for (let attempt = 0; attempt < 12; attempt++) {
    const doc = clone(parent);
    doc.name = `mut_${seed.toString(36)}`;
    let mutation = "";

    // ---- directed repairs: parent died on a specific floor ----
    if (hint === "risk" && rng() < 0.75) {
      // died on drawdown / worst-month: tame the risk overlay without touching the signal
      const r = doc.risk;
      const choice = rng();
      if (choice < 0.35) { r.stopAtrMult = Number((1.2 + rng() * 1.3).toFixed(1)); mutation = "repair_tighten_stop"; }
      else if (choice < 0.65) { r.trailAtrMult = Number((1.8 + rng() * 1.7).toFixed(1)); mutation = "repair_add_trail"; }
      else if (choice < 0.85) { r.volTargetAnnual = Number((0.15 + rng() * 0.08).toFixed(2)); mutation = "repair_lower_voltarget"; }
      else {
        const filter = genFilter(rng, doc.params);
        doc.longEntry = { op: "and", a: filter, b: doc.longEntry };
        if (doc.shortEntry) doc.shortEntry = { op: "and", a: invertBool(filter), b: doc.shortEntry };
        mutation = "repair_regime_gate";
      }
      const all = doc.params;
      doc.params = capParams(all);
      const folded = foldMissingParams(doc, all);
      folded.hypothesis = `${parent.hypothesis.slice(0, 140)} [repair: ${mutation}]`;
      if (validateStrategy(folded).length === 0) return { doc: folded, mutation };
      continue;
    }
    if (hint === "consistency" && rng() < 0.7) {
      // died on positive-months: slow the signal or gate it to calm regimes
      if (rng() < 0.5) {
        const keys = Object.keys(doc.params).filter((k) => doc.params[k].int);
        if (keys.length) {
          const k2 = pick(rng, keys);
          const ps = doc.params[k2];
          ps.default = Math.round(Math.min(ps.max * 2, ps.default * (1.4 + rng() * 0.8)));
          ps.max = Math.max(ps.max, ps.default);
          mutation = `repair_slow:${k2}`;
        }
      }
      if (!mutation) {
        const volRank: Expr = { op: "pctrank", src: { op: "atr", src: { op: "price", field: "close" }, period: { op: "const", value: 14 } }, period: { op: "const", value: 150 } };
        doc.longEntry = { op: "and", a: { op: "lt", a: volRank, b: freshParam(doc.params, 0.4, 0.9, 0.65, false) }, b: doc.longEntry };
        mutation = "repair_calm_gate";
      }
      const all = doc.params;
      doc.params = capParams(all);
      const folded = foldMissingParams(doc, all);
      folded.hypothesis = `${parent.hypothesis.slice(0, 140)} [repair: ${mutation}]`;
      if (validateStrategy(folded).length === 0) return { doc: folded, mutation };
      continue;
    }
    if (hint === "generalize" && rng() < 0.6) {
      // died cross-symbol/portfolio: strip the most BTC-specific structure — simplify
      const n = doc.longEntry as unknown as AnyNode;
      if (n.op === "and") {
        doc.longEntry = (rng() < 0.5 ? n.a : n.b) as Expr;
        mutation = "repair_simplify_entry";
      } else if (doc.params && Object.keys(doc.params).length > 2) {
        // widen param ranges so per-symbol re-tuning has room
        for (const ps of Object.values(doc.params)) { ps.min = ps.int ? Math.max(1, Math.round(ps.min * 0.6)) : ps.min * 0.6; ps.max = ps.int ? Math.round(ps.max * 1.5) : ps.max * 1.5; }
        mutation = "repair_widen_ranges";
      }
      if (mutation) {
        const all = doc.params;
        doc.params = capParams(all);
        const folded = foldMissingParams(doc, all);
        folded.hypothesis = `${parent.hypothesis.slice(0, 140)} [repair: ${mutation}]`;
        if (validateStrategy(folded).length === 0) return { doc: folded, mutation };
        continue;
      }
    }

    // GRAFT MACRO: graft a PROVEN building block from the toolkit onto the entry
    // (the audit's "stop rediscovering blocks node-by-node" fix). Isolated branch —
    // bypasses the legacy ladder entirely so no existing thresholds shift. A gate
    // macro is AND-ed onto longEntry; the short side gets the same gate if the macro
    // is regime-symmetric (trend-quality/vol-calm/range) or its inverse if it's
    // directional (trend-confirm/momentum/funding). Bandit-selectable + ledger-attributed.
    if (bandit?.forcedOp === "graft_macro") {
      const regime = rng() < 0.5 ? "trend" : "any";
      const macro = pickGateMacro(rng, regime);
      const mk = (min: number, max: number, def: number, int = true): Expr => freshParam(doc.params, min, max, def, int);
      const gate = macro.build(rng, mk);
      doc.longEntry = { op: "and", a: gate, b: doc.longEntry };
      if (doc.shortEntry) doc.shortEntry = { op: "and", a: macro.symmetric ? clone(gate) : invertBool(gate), b: doc.shortEntry };
      mutation = `graft_macro:${macro.key}`;
      const all = doc.params;
      doc.params = capParams(all);
      const folded = foldMissingParams(doc, all);
      folded.hypothesis = `${parent.hypothesis.slice(0, 130)} [grafted: ${macro.key}]`;
      if (validateStrategy(folded).length === 0) return { doc: folded, mutation };
      continue;
    }

    // bandit-driven operator choice: when a recipe is forced, snap `kind` to
    // that family's bucket; otherwise keep the legacy uniform ladder.
    const kind = bandit?.forcedOp ? OP_KIND[bandit.forcedOp] : rng();
    try {
      if (kind < 0.2) {
        // op swap somewhere
        const exprs = [doc.longEntry, doc.longExit, doc.shortEntry, doc.shortExit].filter(Boolean) as Expr[];
        const nodes = exprs.flatMap((e) => collectNodes(e)).filter((n) => OP_SWAPS[n.op]);
        if (!nodes.length) continue;
        const node = pick(rng, nodes);
        const newOp = pick(rng, OP_SWAPS[node.op]);
        mutation = `op_swap:${node.op}->${newOp}`;
        node.op = newOp;
      } else if (kind < 0.4) {
        // widen/shift a param's bounds + default
        const keys = Object.keys(doc.params);
        if (!keys.length) continue;
        const k = pick(rng, keys);
        const p = doc.params[k];
        const factor = 0.6 + rng() * 1.2;
        p.default = p.int ? Math.round(p.default * factor) : p.default * factor;
        p.min = Math.min(p.min, p.default);
        p.max = Math.max(p.max, p.default);
        mutation = `param_shift:${k}x${factor.toFixed(2)}`;
      } else if (kind < 0.48) {
        // add a generic regime filter conjunct to the entry
        const params = doc.params;
        const filter = genFilter(rng, params);
        doc.longEntry = { op: "and", a: filter, b: doc.longEntry };
        if (doc.shortEntry) doc.shortEntry = { op: "and", a: invertBool(filter), b: doc.shortEntry };
        mutation = "add_filter";
      } else if (kind < 0.55) {
        // CHOP-GATE: attach an explicit trend-quality / anti-whipsaw gate (ADX /
        // efficiency-ratio / choppiness) to BOTH long and short — sit out chop.
        const close: Expr = { op: "price", field: "close" };
        const cg = rng();
        const gate: Expr = cg < 0.4
          ? { op: "gt", a: { op: "adx", src: close, period: freshParam(doc.params, 7, 30, 14) }, b: freshParam(doc.params, 18, 35, 25, false) }
          : cg < 0.75
          ? { op: "gt", a: { op: "effratio", src: close, period: freshParam(doc.params, 10, 60, 20) }, b: freshParam(doc.params, 0.25, 0.6, 0.4, false) }
          : { op: "lt", a: { op: "choppiness", src: close, period: freshParam(doc.params, 10, 30, 14) }, b: freshParam(doc.params, 38, 60, 50, false) };
        doc.longEntry = { op: "and", a: gate, b: doc.longEntry };
        if (doc.shortEntry) doc.shortEntry = { op: "and", a: gate, b: doc.shortEntry };
        mutation = "chop_gate";
      } else if (kind < 0.65) {
        // remove a conjunct (simplify)
        const n = doc.longEntry as unknown as AnyNode;
        if (n.op !== "and") continue;
        doc.longEntry = (rng() < 0.5 ? n.a : n.b) as Expr;
        mutation = "remove_filter";
      } else if (kind < 0.78) {
        // replace the exit
        doc.longExit = genExit(rng, doc.params, doc.longEntry);
        if (doc.shortExit) doc.shortExit = invertBool(doc.longExit);
        mutation = "new_exit";
      } else if (kind < 0.88) {
        // direction flip: long-only -> add shorts, or invert
        if (doc.shortEntry) { doc.shortEntry = undefined; doc.shortExit = undefined; mutation = "drop_shorts"; }
        else { doc.shortEntry = invertBool(doc.longEntry); doc.shortExit = invertBool(doc.longExit); mutation = "add_shorts"; }
      } else {
        // risk/leverage/timeframe overlay tweak
        const r = doc.risk;
        const roll = rng();
        if (roll < 0.25) { r.stopAtrMult = r.stopAtrMult ? undefined : Number((1.5 + rng() * 2.5).toFixed(1)); mutation = "toggle_stop"; }
        else if (roll < 0.45) { r.trailAtrMult = r.trailAtrMult ? undefined : Number((2 + rng() * 3).toFixed(1)); mutation = "toggle_trail"; }
        else if (roll < 0.62) {
          // toggle / tune the PROFIT trailing stop (let-winners-run, lock-in-profit)
          if (r.trailActivate !== undefined && rng() < 0.5) {
            // tune the existing activate/offset levels
            r.trailActivate = Number(Math.min(0.6, Math.max(0.05, r.trailActivate * (0.7 + rng() * 0.9))).toFixed(2));
            r.trailOffset = Number(Math.min(0.2, Math.max(0.02, (r.trailOffset ?? 0.05) * (0.7 + rng() * 0.9))).toFixed(2));
            mutation = "tune_profit_trail";
          } else if (r.trailActivate !== undefined) {
            r.trailActivate = undefined; r.trailOffset = undefined; mutation = "drop_profit_trail";
          } else {
            r.trailActivate = Number((0.1 + rng() * 0.3).toFixed(2)); r.trailOffset = Number((0.03 + rng() * 0.09).toFixed(2)); mutation = "add_profit_trail";
          }
        }
        else if (roll < 0.82) {
          const f = 0.7 + rng() * 0.9;
          r.volTargetAnnual = Number(Math.min(0.6, Math.max(0.1, r.volTargetAnnual * f)).toFixed(2));
          r.maxLeverage = Number(Math.min(4, Math.max(1, r.maxLeverage * f)).toFixed(1));
          mutation = `leverage_x${f.toFixed(2)}`;
        } else {
          const tfs: ("1h" | "4h" | "1d")[] = ["1h", "4h", "1d"];
          const cur = doc.tf ?? "1h";
          doc.tf = pick(rng, tfs.filter((t) => t !== cur));
          mutation = `tf_shift:${cur}->${doc.tf}`;
        }
      }
      const all = doc.params;
      doc.params = capParams(all);
      const folded = foldMissingParams(doc, all);
      folded.hypothesis = `${parent.hypothesis.slice(0, 140)} [mutated: ${mutation}]`;
      if (validateStrategy(folded).length === 0) return { doc: folded, mutation };
    } catch { /* try again */ }
  }
  return { doc: clone(parent), mutation: "noop" };
}
