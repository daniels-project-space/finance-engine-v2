
import type { WfReport } from "../walkforward";
import type { StressReport } from "../stress";
import type { Bars, StrategyDoc } from "../types";

export function summarizeWf(wf: WfReport) {
  return {
    windows: wf.windows.length, pooledSharpe: wf.pooledSharpe, meanWindowSharpe: wf.meanWindowSharpe,
    pctPositive: wf.pctPositive, worstWindowRet: wf.worstWindowRet, pooledMaxDD: wf.pooledMaxDD, totalOosTrades: wf.totalOosTrades,
  };
}

export function slimStress(s: StressReport) {
  return { baseSharpe: s.baseSharpe, slipRamp: s.slipRamp, perturbedMeanSharpe: s.perturbedMeanSharpe, crisis: s.crisis, ddShufflePct: s.ddShufflePct };
}

/** median of per-window tuned params — robust "deployment" parameterization */
export function medianParams(doc: StrategyDoc, wf: WfReport): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(doc.params ?? {})) {
    const vals = wf.windows.map((w) => w.params[k]).filter((v) => v !== undefined).sort((a, b) => a - b);
    if (!vals.length) { out[k] = doc.params[k].default; continue; }
    let v = vals[Math.floor(vals.length / 2)];
    if (doc.params[k].int) v = Math.round(v);
    out[k] = v;
  }
  return out;
}

/** compact USD formatter for shadow log lines ($1.2M, $500k, $750). */
export function fmtUsd(x: number): string {
  if (!Number.isFinite(x)) return "n/a";
  if (x >= 1e9) return `$${(x / 1e9).toFixed(1)}B`;
  if (x >= 1e6) return `$${(x / 1e6).toFixed(1)}M`;
  if (x >= 1e3) return `$${(x / 1e3).toFixed(0)}k`;
  return `$${x.toFixed(0)}`;
}

export function sliceBars(bars: Bars, fromI: number, toI: number): Bars {
  const lo = bars.t[fromI], hi = bars.t[toI];
  const sliceStamps = (st?: number[], sv?: number[]): { t?: number[]; v?: number[] } => {
    if (!st || !sv) return {};
    const t: number[] = [], v: number[] = [];
    for (let i = 0; i < st.length; i++) if (st[i] >= lo && st[i] <= hi) { t.push(st[i]); v.push(sv[i]); }
    return { t, v };
  };
  const oiS = sliceStamps(bars.oiT, bars.oiV);
  const lsrS = sliceStamps(bars.lsrT, bars.lsrR);
  return {
    symbol: bars.symbol, tf: bars.tf,
    t: bars.t.slice(fromI, toI + 1), o: bars.o.slice(fromI, toI + 1), h: bars.h.slice(fromI, toI + 1),
    l: bars.l.slice(fromI, toI + 1), c: bars.c.slice(fromI, toI + 1), v: bars.v.slice(fromI, toI + 1),
    fundingT: bars.fundingT?.filter((t) => t >= lo && t <= hi),
    fundingR: bars.fundingT ? bars.fundingR?.filter((_, i) => (bars.fundingT as number[])[i] >= lo && (bars.fundingT as number[])[i] <= hi) : undefined,
    // WAVE-3a: carry crypto-native series through slicing (basis is bar-aligned; oi/lsr are stamps)
    spotC: bars.spotC ? bars.spotC.slice(fromI, toI + 1) : undefined,
    oiT: oiS.t, oiV: oiS.v, lsrT: lsrS.t, lsrR: lsrS.v,
  };
}
