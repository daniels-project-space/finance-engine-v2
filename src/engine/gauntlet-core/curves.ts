
import type { Curve } from "./types";
export type { Curve };

/** Downsample an equity path to ≤maxPts points for dashboard storage. */
export function downsampleCurve(ts: number[], eq: Float64Array | number[], fromI: number, toI: number, maxPts = 300): Curve {
  const n = toI - fromI + 1;
  const step = Math.max(1, Math.ceil(n / maxPts));
  const t: number[] = [], e: number[] = [];
  for (let i = fromI; i <= toI; i += step) {
    t.push(ts[i]);
    e.push(Number((eq as Float64Array)[i]));
  }
  if (t[t.length - 1] !== ts[toI]) { t.push(ts[toI]); e.push(Number((eq as Float64Array)[toI])); }
  return { t, eq: e };
}
