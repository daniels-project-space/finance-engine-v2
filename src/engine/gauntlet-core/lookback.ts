
import type { Expr, StrategyDoc } from "../types";

/** Largest indicator lookback in bars, resolving param-valued periods. Used to
 *  size the purge window + embargo for the leakage-cleaned WF (shadow). */
export function maxIndicatorLookback(doc: StrategyDoc, params: Record<string, number>): number {
  let max = 1;
  const visit = (e: Expr | undefined) => {
    if (!e || typeof e !== "object") return;
    const n = e as Record<string, unknown>;
    const p = n.period as Record<string, unknown> | undefined;
    if (p) {
      let v = 0;
      if (p.op === "const") v = Number(p.value);
      else if (p.op === "param") v = Number(params[String(p.name)] ?? doc.params?.[String(p.name)]?.default ?? 0);
      if (Number.isFinite(v) && v > max) max = Math.ceil(v);
    }
    for (const k of ["src", "period", "a", "b"]) visit(n[k] as Expr | undefined);
  };
  for (const e of [doc.longEntry, doc.longExit, doc.shortEntry, doc.shortExit]) visit(e);
  return max;
}
