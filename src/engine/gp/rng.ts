
import type { Expr, ParamSpec, PriceField } from "../types";

export type Rng = () => number;

export const FIELDS: PriceField[] = ["open", "high", "low", "close", "volume"];
export const SMOOTHERS = ["ema", "sma", "wma"] as const;
export const NORMALIZERS = ["zscore", "pctrank", "rsi"] as const;

// ---- CALIBRATION PASS: IC-steered generation (config-gated, cold-start safe) --
// generateBatch reads the persisted signal-IC report and calls setIcBias() with a
// per-crypto-leaf-family weight derived from the ranking (basis / funding / oi /
// lsr). The GP grammar sampler then PREFERS high-IC crypto-native inputs instead
// of choosing uniformly. With no report (cold start) the bias is null => the old
// uniform behavior is preserved exactly. Deterministic given a seed.
export type CryptoLeafFamily = "funding" | "basis" | "oi" | "lsr";
let IC_BIAS: Record<CryptoLeafFamily, number> | null = null;
/** Set (or clear) the IC-derived per-family weight for crypto-native feature
 *  selection. Pass null to restore uniform sampling. */
export function setIcBias(weights: Record<CryptoLeafFamily, number> | null): void { IC_BIAS = weights; }
export function getIcBias(): Record<CryptoLeafFamily, number> | null { return IC_BIAS; }

/** Weighted pick over the 4 crypto-leaf families using the IC bias; uniform when
 *  no bias is set. Returns the chosen family. */
export function pickCryptoFamily(rng: Rng): CryptoLeafFamily {
  const fams: CryptoLeafFamily[] = ["funding", "basis", "oi", "lsr"];
  if (!IC_BIAS) return pick(rng, fams);
  const w = fams.map((f) => Math.max(1e-3, IC_BIAS![f] ?? 1e-3));
  const sum = w.reduce((a, b) => a + b, 0);
  let r = rng() * sum;
  for (let i = 0; i < fams.length; i++) { r -= w[i]; if (r <= 0) return fams[i]; }
  return fams[fams.length - 1];
}

let nameCounter = 0;
export function freshParam(params: Record<string, ParamSpec>, min: number, max: number, def: number, int = true): Expr {
  const name = `p${Object.keys(params).length}_${nameCounter++ % 1000}`;
  params[name] = { min, max, default: def, int };
  return { op: "param", name };
}

export function pick<T>(rng: Rng, arr: readonly T[]): T { return arr[Math.floor(rng() * arr.length)]; }
export function randInt(rng: Rng, lo: number, hi: number): number { return lo + Math.floor(rng() * (hi - lo + 1)); }
