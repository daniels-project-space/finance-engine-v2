
import { DEFAULT_FEE_BPS, SLIP_BPS, PPY } from "../types";

/** Equal-weight merge of per-bar OOS return streams aligned by timestamp. */
export function mergePortfolio(streams: { t: Float64Array; ret: Float64Array }[]): { t: number[]; ret: number[] } {
  const acc = new Map<number, { s: number; n: number }>();
  for (const st of streams) {
    for (let i = 0; i < st.t.length; i++) {
      const ts = st.t[i];
      const cur = acc.get(ts);
      if (cur) { cur.s += st.ret[i]; cur.n++; }
      else acc.set(ts, { s: st.ret[i], n: 1 });
    }
  }
  const t = Array.from(acc.keys()).sort((a, b) => a - b);
  // equal weight across the FULL universe: idle symbols contribute 0, so divide by stream count
  const N = Math.max(1, streams.length);
  return { t, ret: t.map((ts) => (acc.get(ts) as { s: number; n: number }).s / N) };
}

export function seriesStats(ret: number[], t: number[], ppy: number) {
  const n = Math.max(1, ret.length);
  let s = 0, sq = 0;
  for (const r of ret) { s += r; sq += r * r; }
  const mean = s / n, sd = Math.sqrt(Math.max(0, sq / n - mean * mean));
  const sharpe = sd > 1e-12 ? (mean / sd) * Math.sqrt(ppy) : 0;
  let eq = 1, peak = 1, maxDD = 0;
  const monthly = new Map<string, number>();
  const eqOut = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    eq *= 1 + ret[i];
    eqOut[i] = eq;
    if (eq > peak) peak = eq;
    const d = eq / peak - 1; if (d < maxDD) maxDD = d;
    const dte = new Date(t[i]);
    const ym = `${dte.getUTCFullYear()}-${String(dte.getUTCMonth() + 1).padStart(2, "0")}`;
    monthly.set(ym, (monthly.get(ym) ?? 1) * (1 + ret[i]));
  }
  const months = Array.from(monthly.values());
  const pctPositive = months.length ? months.filter((g) => g > 1).length / months.length : 0;
  const worstMonth = months.length ? Math.min(...months) - 1 : 0;
  const years = n / ppy;
  const totalRet = eq - 1;
  const cagr = years > 0.2 && eq > 0 ? Math.pow(eq, 1 / years) - 1 : 0;
  return { sharpe, maxDD, pctPositive, worstMonth, equity: eqOut, totalRet, cagr, months: months.length };
}

export function optsFor(symbol: string, tf: string) {
  return {
    cost: { feeBps: DEFAULT_FEE_BPS, slipBps: SLIP_BPS[symbol] ?? 4 },
    ppy: PPY[tf] ?? 8760,
  };
}
