
import { loadBars } from "../lib/data";
import { DEFAULT_FEE_BPS } from "../engine/types";
import { buildTrendDaily, type TrendBetaDoc } from "../engine/trendbeta";
import type { ForwardStep } from "./types";

// TREND-BETA forward step: long-flat ONE coin when close > SMA(win), else flat.
// Decision at the latest CLOSED day uses closes <= that day (point-in-time SMA, no
// look-ahead). Charges fee+slip on flips + funding while long. Same paper P&L path.
export async function trendForwardStep(
  doc: TrendBetaDoc, params: Record<string, number>, equity: number,
  prevWeight: number, prevPrice: number, lastStepTs: number | undefined,
): Promise<ForwardStep | null> {
  const bars = await loadBars(doc.symbol, "1d");
  if (!bars) return null;
  const S = buildTrendDaily(bars);
  const n = S.t.length;
  const win = Math.max(20, Math.round(params.smaWin ?? doc.smaWin));
  if (n < win + 2) return null;
  const SLIP_D: Record<string, number> = { "BTC/USDT": 1.5, "ETH/USDT": 2, "SOL/USDT": 3 };
  const slip = (SLIP_D[doc.symbol] ?? 3) / 1e4;
  const maxLev = Math.max(1, doc.risk.maxLeverage ?? 1);
  const i = n - 1;                                   // latest CLOSED day
  const closeI = bars.c[bars.c.length - 1];
  // mark-to-market: prev weight earned the move into day i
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
  // SMA over closes (i-win, i] — only info <= i (no look-ahead)
  let sma = 0; for (let k = i - win + 1; k <= i; k++) sma += S.close[k]; sma /= win;
  // HONEST LIQUIDATION (leveraged only): if the intrabar low on the day just closed
  // breached the liq distance (1/lev - maint margin), the leveraged long is wiped.
  // At 1.5x the distance is ~-66% intrabar so this ~never triggers on a daily bar —
  // but it tracks the real flash-crash tail that a daily model understates.
  const MAINT = 0.005;
  if (maxLev > 1 && prevWeight > 0 && prevPrice > 0 && bars.l && bars.l.length === bars.c.length) {
    const intrabarLow = bars.l[bars.l.length - 1] / prevPrice - 1;
    const liqDist = -(1 / prevWeight - MAINT);
    if (intrabarLow <= liqDist) {
      // wiped to liquidation: lose the full margin on the position, go flat
      portRet = liqDist; 
      const np = [{ symbol: doc.symbol, weight: 0, entryPrice: closeI }];
      return { stepTs: S.t[i], portRet, newPositions: np, trades: [{ symbol: doc.symbol, ts: S.t[i], weightFrom: prevWeight, weightTo: 0, price: closeI, fillPrice: closeI, costUsd: 0, note: `LIQUIDATED ${maxLev}x` }] };
    }
  }
  const wTo = S.close[i] > sma ? maxLev : 0;          // long if above SMA, else flat
  const trades: ForwardStep["trades"] = [];
  if (Math.abs(wTo - prevWeight) > 0.02) {
    const side = Math.sign(wTo - prevWeight);
    const tradeCost = Math.abs(wTo - prevWeight) * (DEFAULT_FEE_BPS / 1e4 + slip);
    portRet -= tradeCost;
    trades.push({ symbol: doc.symbol, ts: S.t[i], weightFrom: prevWeight, weightTo: wTo, price: closeI, fillPrice: closeI * (1 + side * slip), costUsd: tradeCost * equity, note: `trend:sma${win}` });
  }
  const newPositions = [{ symbol: doc.symbol, weight: Math.abs(wTo - prevWeight) > 0.02 ? wTo : prevWeight, entryPrice: closeI }];
  return { stepTs: S.t[i], portRet, newPositions, trades };
}
