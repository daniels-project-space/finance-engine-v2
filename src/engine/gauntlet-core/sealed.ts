
import { indexOfTs, runBacktest } from "../backtest";
import { PPY, tfScale, type Bars, type GateFloors, type StrategyDoc } from "../types";
import type { Curve } from "./types";
import { downsampleCurve } from "./curves";
import { optsFor, mergePortfolio, seriesStats } from "./stats";

/** S6 sealed holdout math on the DEPLOYED equal-weight portfolio (one-shot
 *  enforcement lives in the task layer). universeBars = all same-tf symbols. */
export function evaluateSealed(
  doc: StrategyDoc, universeBars: Bars[], params: Record<string, number>, sealTs: number, floors: GateFloors,
): { passed: boolean; reason?: string; sharpe: number; ret: number; maxDD: number; cagr: number; trades: number; curve: Curve } {
  const ppy = PPY[universeBars[0].tf] ?? 8760;
  let trades = 0;
  const streams: { t: Float64Array; ret: Float64Array }[] = [];
  for (const bars of universeBars) {
    const opts = optsFor(bars.symbol, bars.tf);
    const sealI = indexOfTs(bars.t, sealTs);
    const endI = bars.t.length - 1;
    if (endI - sealI < 100) continue;
    const warmStart = Math.max(1, sealI - 1000);
    const res = runBacktest(doc, bars, params, opts, { startI: warmStart, endI });
    const t = new Float64Array(endI - sealI + 1);
    const r = new Float64Array(endI - sealI + 1);
    for (let i = sealI; i <= endI; i++) { t[i - sealI] = bars.t[i]; r[i - sealI] = res.ret[i]; }
    streams.push({ t, ret: r });
    for (const tr of res.trades) if (tr.entryI >= sealI) trades++;
  }
  if (!streams.length) return { passed: false, reason: "no sealed data", sharpe: 0, ret: 0, maxDD: 0, cagr: 0, trades: 0, curve: { t: [], eq: [] } };
  const port = mergePortfolio(streams);
  const ps = seriesStats(port.ret, port.t, ppy);
  const curve = downsampleCurve(port.t, ps.equity, 0, port.t.length - 1, 150);
  const base = { sharpe: ps.sharpe, ret: ps.totalRet, maxDD: ps.maxDD, cagr: ps.cagr, trades, curve };
  const minTrades = Math.max(3, Math.ceil(floors.sealedMinTrades * tfScale(universeBars[0].tf)));
  if (trades < minTrades) return { passed: false, reason: `${trades} sealed trades < ${minTrades}`, ...base };
  if (ps.sharpe < floors.sealedMinSharpe) return { passed: false, reason: `sealed portfolio sharpe ${ps.sharpe.toFixed(2)} < ${floors.sealedMinSharpe}`, ...base };
  if (ps.totalRet <= 0) return { passed: false, reason: `sealed return ${(ps.totalRet * 100).toFixed(1)}% <= 0`, ...base };
  if (ps.maxDD < floors.sealedMaxDD) return { passed: false, reason: `sealed maxDD ${(ps.maxDD * 100).toFixed(0)}%`, ...base };
  return { passed: true, ...base };
}
