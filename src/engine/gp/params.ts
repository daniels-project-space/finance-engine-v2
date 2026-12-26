
import type { Expr, ParamSpec, StrategyDoc } from "../types";

export type AnyNode = Record<string, unknown> & { op: string };
export function clone<T>(x: T): T { return JSON.parse(JSON.stringify(x)) as T; }

// effective node + param count for the simplicity bias (fewer = strongly preferred).
export function complexityOf(doc: StrategyDoc): { nodes: number; params: number } {
  const count = (e: unknown): number => {
    if (!e || typeof e !== "object") return 0;
    let n = 1; const o = e as Record<string, unknown>;
    for (const k of ["a", "b", "src", "period"]) if (o[k]) n += count(o[k]);
    return n;
  };
  return { nodes: count(doc.longEntry) + count(doc.longExit) + count(doc.shortEntry) + count(doc.shortExit), params: Object.keys(doc.params).length };
}
export function invertBool(e: Expr): Expr {
  const n = e as unknown as AnyNode;
  if (n.op === "gt") return { ...(clone(n) as object), op: "lt" } as unknown as Expr;
  if (n.op === "lt") return { ...(clone(n) as object), op: "gt" } as unknown as Expr;
  if (n.op === "crossover") return { ...(clone(n) as object), op: "crossunder" } as unknown as Expr;
  if (n.op === "crossunder") return { ...(clone(n) as object), op: "crossover" } as unknown as Expr;
  if (n.op === "and") return { op: "and", a: invertBool(n.a as Expr), b: invertBool(n.b as Expr) };
  return { op: "not", a: clone(e) };
}

/** keep at most maxParams params: fold extras to consts at their defaults */
export function capParams(params: Record<string, ParamSpec>): Record<string, ParamSpec> {
  const keys = Object.keys(params);
  if (keys.length <= 6) return params;
  // keep the 6 widest-range params (most tunable value), demote rest handled at validate time
  const ranked = keys.sort((x, y) => (params[y].max - params[y].min) / Math.max(1e-9, Math.abs(params[y].default)) - (params[x].max - params[x].min) / Math.max(1e-9, Math.abs(params[x].default)));
  const keep = new Set(ranked.slice(0, 6));
  const out: Record<string, ParamSpec> = {};
  for (const k of keys) if (keep.has(k)) out[k] = params[k];
  return out;
}

/** Replace param refs not present in spec with consts (after capParams). */
export function foldMissingParams(doc: StrategyDoc, defaults: Record<string, ParamSpec>): StrategyDoc {
  const d = clone(doc);
  const walk = (m: AnyNode) => {
    for (const k of ["src", "period", "a", "b"]) {
      if (!m[k]) continue;
      const child = m[k] as AnyNode;
      if (child.op === "param" && !d.params[child.name as string]) {
        const spec = defaults[child.name as string];
        (m as Record<string, unknown>)[k] = { op: "const", value: spec ? spec.default : 14 };
      } else walk(child);
    }
  };
  for (const e of [d.longEntry, d.longExit, d.shortEntry, d.shortExit]) if (e) walk(e as unknown as AnyNode);
  return d;
}
