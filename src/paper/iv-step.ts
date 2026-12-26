
import { loadBars } from "../lib/data";
import { DEFAULT_FEE_BPS } from "../engine/types";
import { buildIvDaily, type IvSleeveDoc } from "../engine/ivsleeve";
import { loadDvol, dvolMap, dvolCurrencyFor } from "../lib/deribit";
import type { ForwardStep } from "./types";

// IV-vol sleeve forward step: long-flat ONE coin (BTC/ETH) from the point-in-time
// DVOL / IV-RV z-score regime. Mirrors backtestIv's decision rule (zPast reads
// ONLY days strictly before i, so the weight at the latest closed day uses no
// future info — no look-ahead). Feeds the same paper P&L tracking.
export async function ivForwardStep(
  doc: IvSleeveDoc, params: Record<string, number>, equity: number,
  prevWeight: number, prevPrice: number, lastStepTs: number | undefined,
): Promise<ForwardStep | null> {
  const cur = dvolCurrencyFor(doc.symbol);
  if (!cur) return null;
  const [bars, dvolSeries] = await Promise.all([loadBars(doc.symbol, "1d"), loadDvol(cur)]);
  if (!bars || !dvolSeries) return null;
  const S = buildIvDaily(bars, dvolMap(dvolSeries), doc.rvWin);
  const n = S.t.length;
  if (n < 2) return null;
  const zWin = Math.max(20, Math.round(params.zWin ?? doc.zWin));
  const thresh = params.thresh ?? doc.thresh;
  const SLIP_D: Record<string, number> = { "BTC/USDT": 1.5, "ETH/USDT": 2 };
  const slip = (SLIP_D[doc.symbol] ?? 2) / 1e4;
  // trailing z over days STRICTLY before i (point-in-time, matches engine zPast)
  const zPast = (arr: number[], i: number, win: number): number => {
    const lo = Math.max(0, i - win); let s = 0, sq = 0, k = 0;
    for (let j = lo; j < i; j++) { s += arr[j]; sq += arr[j] * arr[j]; k++; }
    if (k < 20) return 0;
    const m = s / k, sd = Math.sqrt(Math.max(1e-12, sq / k - m * m));
    return (arr[i] - m) / sd;
  };
  const ivrv = S.dvol.map((d, i) => d - S.rv[i]);
  const i = n - 1;                                  // the latest CLOSED day
  // mark-to-market: prev weight earned the move into day i (close_{i-1} -> close_i)
  const closeI = bars.c[bars.c.length - 1];
  let portRet = 0;
  if (prevWeight !== 0 && prevPrice > 0) portRet += prevWeight * (closeI / prevPrice - 1);
  // funding while long since last step (point-in-time)
  if (bars.fundingT && bars.fundingR && lastStepTs) {
    for (let fi = bars.fundingT.length - 1; fi >= 0; fi--) {
      const ft = bars.fundingT[fi];
      if (ft <= lastStepTs) break;
      if (ft <= Date.now()) portRet -= prevWeight * bars.fundingR[fi];
    }
  }
  // decide target weight at day i from info <= i (zPast strictly < i)
  let want = 0;
  if (doc.signal === "dvol_high") want = zPast(S.dvol, i, zWin) > thresh ? 1 : 0;
  else if (doc.signal === "dvol_low") want = zPast(S.dvol, i, zWin) < -thresh ? 1 : 0;
  else if (doc.signal === "ivrv_high") want = zPast(ivrv, i, zWin) > thresh ? 1 : 0;
  else want = zPast(ivrv, i, zWin) < -thresh ? 1 : 0;
  const wTo = want * Math.min(doc.risk.maxLeverage, 1);
  const trades: ForwardStep["trades"] = [];
  if (Math.abs(wTo - prevWeight) > 0.02) {
    const side = Math.sign(wTo - prevWeight);
    const tradeCost = Math.abs(wTo - prevWeight) * (DEFAULT_FEE_BPS / 1e4 + slip);
    portRet -= tradeCost;
    trades.push({ symbol: doc.symbol, ts: S.t[i], weightFrom: prevWeight, weightTo: wTo, price: closeI, fillPrice: closeI * (1 + side * slip), costUsd: tradeCost * equity, note: `iv:${doc.signal}` });
  }
  const newPositions = [{ symbol: doc.symbol, weight: Math.abs(wTo - prevWeight) > 0.02 ? wTo : prevWeight, entryPrice: closeI }];
  return { stepTs: S.t[i], portRet, newPositions, trades };
}
