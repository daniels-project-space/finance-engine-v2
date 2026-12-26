
import { loadBars, attachOnchain } from "../lib/data";
import { DEFAULT_FEE_BPS } from "../engine/types";
import { blendTargetNow, type BlendSleeveDoc } from "../engine/blendsleeve";
import type { ForwardStep } from "./types";

// BLEND forward step: the 70/30 on-chain-overlay / BTC-trend blend trades ONE coin
// (BTC) at the COMBINED target weight = wOnchain*legA + (1-wOnchain)*legB, computed
// point-in-time from the latest CLOSED day (NUPL = 1-1/MVRV with attached on-chain +
// 200d-MA confirm for Leg A; close>SMA(smaWin) for Leg B). Both legs are long-flat;
// the blend weight is in [0,1] (no leverage). Mark-to-market + fee/slip on the weight
// change + funding while exposed feed the SAME paper P&L accounting as every sleeve.
export async function blendForwardStep(
  doc: BlendSleeveDoc, equity: number,
  prevWeight: number, prevPrice: number, lastStepTs: number | undefined,
): Promise<ForwardStep | null> {
  const bars0 = await loadBars(doc.symbol, "1d");
  if (!bars0) return null;
  const bars = await attachOnchain(bars0, doc.symbol);   // NUPL needs MVRV attached
  const t = blendTargetNow(doc, bars);
  if (!t) return null;
  const SLIP_D: Record<string, number> = { "BTC/USDT": 1.5, "ETH/USDT": 2, "SOL/USDT": 3 };
  const slip = (SLIP_D[doc.symbol] ?? 3) / 1e4;
  const closeI = t.lastClose;
  // mark-to-market: prev weight earned the move into the latest closed day
  let portRet = 0;
  if (prevWeight !== 0 && prevPrice > 0) portRet += prevWeight * (closeI / prevPrice - 1);
  // funding while exposed since last step (point-in-time)
  if (bars.fundingT && bars.fundingR && lastStepTs) {
    for (let fi = bars.fundingT.length - 1; fi >= 0; fi--) {
      const ft = bars.fundingT[fi];
      if (ft <= lastStepTs) break;
      if (ft <= Date.now()) portRet -= prevWeight * bars.fundingR[fi];
    }
  }
  // idle-cash yield: the un-deployed fraction earns a T-bill/USDC rate (one day per
  // applied daily step; applyStep's stepTs idempotency keeps this to ~once/day).
  if (doc.cashYieldApy) portRet += Math.max(0, 1 - prevWeight) * (doc.cashYieldApy / 365);
  const wTo = t.weight;                                   // 0.7*legA + 0.3*legB, in [0,1]
  const trades: ForwardStep["trades"] = [];
  if (Math.abs(wTo - prevWeight) > 0.02) {
    const side = Math.sign(wTo - prevWeight);
    const tradeCost = Math.abs(wTo - prevWeight) * (DEFAULT_FEE_BPS / 1e4 + slip);
    portRet -= tradeCost;
    trades.push({ symbol: doc.symbol, ts: t.lastTs, weightFrom: prevWeight, weightTo: wTo, price: closeI, fillPrice: closeI * (1 + side * slip), costUsd: tradeCost * equity, note: `blend:A${(doc.wOnchain * 100).toFixed(0)}/B${((1 - doc.wOnchain) * 100).toFixed(0)} legA${t.legAW.toFixed(2)} legB${t.legBW.toFixed(2)}` });
  }
  const newPositions = [{ symbol: doc.symbol, weight: Math.abs(wTo - prevWeight) > 0.02 ? wTo : prevWeight, entryPrice: closeI }];
  return { stepTs: t.lastTs, portRet, newPositions, trades };
}
