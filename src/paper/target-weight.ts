
import { computeSignals, toArrays } from "../engine/compile";
import { PPY, type Bars, type StrategyDoc } from "../engine/types";

export const EWMA_LAMBDA = 0.94;

/** Compute the strategy's target weight for a symbol from the latest CLOSED bar. */
export function targetWeight(doc: StrategyDoc, params: Record<string, number>, bars: Bars, prevDir: number, prevPrice = 0): { dir: number; weight: number; lastClose: number; lastTs: number } {
  // use the trailing 3000 bars for warm indicators
  const n = bars.t.length;
  const from = Math.max(0, n - 3000);
  const slice: Bars = {
    symbol: bars.symbol, tf: bars.tf,
    t: bars.t.slice(from), o: bars.o.slice(from), h: bars.h.slice(from),
    l: bars.l.slice(from), c: bars.c.slice(from), v: bars.v.slice(from),
    fundingT: bars.fundingT, fundingR: bars.fundingR, // funding ops need the carry series
  };
  const inp = toArrays(slice);
  const sig = computeSignals(doc, inp, params);
  const i = slice.t.length - 1;
  let dir = prevDir;
  if (dir === 1 && sig.longExit[i]) dir = 0;
  else if (dir === -1 && sig.shortExit && sig.shortExit[i]) dir = 0;
  // ---- STOPS (point-in-time): a held position is also exited by the hard ATR stop
  //      and the profit trailing stop, recomputed from bars <= now. We find the entry
  //      bar by prevPrice and walk the peak favorable close forward (no look-ahead).
  if (dir !== 0 && prevPrice > 0) {
    // locate entry bar: the most recent bar whose close ~= prevPrice (entry fill)
    let entryI = -1;
    for (let k = i; k >= Math.max(1, i - 800); k--) { if (Math.abs(inp.c[k] - prevPrice) / prevPrice < 1e-4) { entryI = k; break; } }
    if (entryI < 0) entryI = Math.max(1, i - 1); // fallback: assume recent
    const closeNow = inp.c[i];
    // hard ATR stop
    const atr = sig.atr14[entryI];
    if (doc.risk.stopAtrMult && Number.isFinite(atr)) {
      const stopLvl = dir === 1 ? prevPrice - doc.risk.stopAtrMult * atr : prevPrice + doc.risk.stopAtrMult * atr;
      if (dir === 1 && closeNow <= stopLvl) dir = 0;
      if (dir === -1 && closeNow >= stopLvl) dir = 0;
    }
    // PROFIT trailing stop: peak favorable close since entry; arm at trailActivate; exit on trailOffset retrace
    const { trailActivate, trailOffset } = doc.risk;
    if (dir !== 0 && trailActivate !== undefined && trailOffset !== undefined && trailActivate > 0 && trailOffset > 0) {
      let peak = inp.c[entryI];
      for (let k = entryI; k <= i; k++) peak = dir === 1 ? Math.max(peak, inp.c[k]) : Math.min(peak, inp.c[k]);
      const curProfit = dir === 1 ? closeNow / prevPrice - 1 : prevPrice / closeNow - 1;
      const retrace = dir === 1 ? peak / closeNow - 1 : closeNow / peak - 1;
      if (curProfit >= trailActivate && retrace >= trailOffset) dir = 0; // armed (ran far) AND gave back trailOffset -> exit
    }
  }
  if (dir === 0) {
    if (sig.longEntry[i]) dir = 1;
    else if (sig.shortEntry && sig.shortEntry[i]) dir = -1;
  }
  // vol targeting from EWMA of close returns
  let ewmaVar = 0; let init = false;
  for (let k = Math.max(1, i - 500); k <= i; k++) {
    const r = inp.c[k] / inp.c[k - 1] - 1;
    if (!init) { ewmaVar = r * r; init = true; } else ewmaVar = EWMA_LAMBDA * ewmaVar + (1 - EWMA_LAMBDA) * r * r;
  }
  const ppy = PPY[bars.tf] ?? 8760;
  const perBarTargetVar = (doc.risk.volTargetAnnual ** 2) / ppy;
  const scale = ewmaVar > 1e-12 ? Math.sqrt(perBarTargetVar / ewmaVar) : 1;
  const weight = dir * Math.min(doc.risk.maxLeverage, Math.max(0, scale));
  return { dir, weight, lastClose: inp.c[i], lastTs: slice.t[i] };
}
