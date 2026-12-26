
import { indexOfTs } from "../backtest";
import { classifyRegimes, regimeBreakdown } from "../regime";
import type { Bars, StrategyDoc } from "../types";

/** distinct configs (by rounded param signature) so CSCV sees real variety. */
export function dedupeConfigs(configs: Record<string, number>[]): Record<string, number>[] {
  const seen = new Set<string>();
  const out: Record<string, number>[] = [];
  for (const c of configs) {
    const key = Object.keys(c).sort().map((k) => `${k}:${c[k].toFixed(4)}`).join("|");
    if (!seen.has(key)) { seen.add(key); out.push(c); }
  }
  return out;
}

/** single-strategy PBO proxy: a small grid of ±10/20% perturbations per param. */
export function proxyConfigGrid(doc: StrategyDoc, base: Record<string, number>): Record<string, number>[] {
  const keys = Object.keys(doc.params ?? {}).filter((k) => Number.isFinite(base[k]));
  const grid: Record<string, number>[] = [{ ...base }];
  for (const k of keys) {
    for (const d of [-0.2, -0.1, 0.1, 0.2]) {
      const spec = doc.params[k];
      let v = base[k] * (1 + d);
      v = Math.min(spec.max, Math.max(spec.min, v));
      if (spec.int) v = Math.round(v);
      if (v === base[k]) continue;
      grid.push({ ...base, [k]: v });
    }
  }
  return dedupeConfigs(grid);
}

/** Regime labels for `primary`, restricted/aligned to the portfolio timestamps. */
export function labelsForTimestamps(primary: Bars, portT: number[]): Int8Array {
  const cls = classifyRegimes(primary.c, { volWindow: 48, trendWindow: 96 });
  // map portfolio ts -> primary index (binary search) -> label
  const out = new Int8Array(portT.length).fill(-1);
  for (let i = 0; i < portT.length; i++) {
    const idx = indexOfTs(primary.t, portT[i]);
    if (idx >= 0 && idx < primary.t.length && primary.t[idx] === portT[i]) out[i] = cls.labels[idx];
  }
  return out;
}

/** name of the worst well-populated regime (for the binding-gate fail message). */
export function worstRegimeName(rb: ReturnType<typeof regimeBreakdown>): string {
  let worst = "n/a", v = Infinity;
  for (const [name, sh] of Object.entries(rb.sharpeByName)) if (sh < v) { v = sh; worst = name; }
  return worst;
}
