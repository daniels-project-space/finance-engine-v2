
import { logger } from "@trigger.dev/sdk";
import { api, convex } from "../lib/convexClient";
import { mergeConfig } from "../lib/appConfig";
import { loadBars } from "../lib/data";
import { DEFAULT_FEE_BPS, SLIP_BPS, type Bars, type StrategyDoc } from "../engine/types";
import { isIvSleeve } from "../engine/ivsleeve";
import { isOcSleeve } from "../engine/onchainsleeve";
import { isXSection } from "../engine/xsection";
import { isTrendBeta } from "../engine/trendbeta";
import { isBlendSleeve } from "../engine/blendsleeve";
import { sendTelegram } from "../lib/telegram";
import type { Id } from "../../convex/_generated/dataModel";
import { ivForwardStep } from "./iv-step";
import { trendForwardStep } from "./trend-step";
import { blendForwardStep } from "./blend-step";
import { core4ForwardStep, isCore4 } from "./core4-step";
import { targetWeight } from "./target-weight";

export async function runPaperStep() {
    const cx = convex();
    const cfg = mergeConfig(await cx.query(api.pipeline.getConfig, { key: "app" }));
    const incubating = await cx.query(api.candidates.listByStage, { stage: "incubating" });
    const eligible = await cx.query(api.candidates.listByStage, { stage: "eligible" });
    const champion = await cx.query(api.candidates.champion, {});
    const actives = [...incubating, ...eligible, ...(champion ? [champion] : [])];
    if (!actives.length) { logger.log("no active paper strategies"); return { stepped: 0 }; }

    // bars cache keyed by symbol|tf — strategies choose their own timeframe
    const barsCache = new Map<string, Bars | null>();
    const getBars = async (sym: string, tf: string): Promise<Bars | null> => {
      const key = `${sym}|${tf}`;
      if (!barsCache.has(key)) barsCache.set(key, await loadBars(sym, tf));
      return barsCache.get(key) ?? null;
    };
    const nSym = cfg.universe.length || 1;
    const costRate = (sym: string) => (DEFAULT_FEE_BPS + (SLIP_BPS[sym] ?? 4)) / 10_000;

    let stepped = 0;
    for (const cand of actives) {
      try {
        const candidateId = cand._id as Id<"candidates">;
        const acct = await cx.query(api.paper.getAccount, { candidateId });
        if (!acct || acct.halted) continue;
        const rawDoc = JSON.parse(cand.dsl) as unknown;
        const params = cand.bestParams ? JSON.parse(cand.bestParams) as Record<string, number> : {};
        const positions = await cx.query(api.paper.positionsFor, { candidateId });
        const posBySym = new Map(positions.map((p) => [p.symbol, p]));

        let stepTs = 0;
        let portRet = 0;
        let costUsd = 0;
        let newPositions: { symbol: string; weight: number; entryPrice?: number }[] = [];
        let trades: { symbol: string; ts: number; weightFrom: number; weightTo: number; price: number; fillPrice: number; costUsd: number; note?: string }[] = [];

        // ---- KIND-AWARE DISPATCH ----------------------------------------------
        // ivsleeve trades ONE coin from the point-in-time DVOL signal; onchain /
        // xsection have their own engines (framework ready, not yet seeded). DSL
        // sleeves use the per-symbol compiled-expr path below.
        if (isCore4(rawDoc)) {
          // FLAGSHIP CORE-4 portfolio: step all 4 coins, combine equal-weight x leverage.
          const prevMap = new Map(positions.map((p) => [p.symbol, { weight: p.weight, entryPrice: p.entryPrice }]));
          const step = await core4ForwardStep(rawDoc, acct.equity, prevMap, acct.lastStepTs, getBars);
          if (!step) { logger.log(`core4 "${cand.name}": bars unavailable, skipped`); continue; }
          stepTs = step.stepTs; portRet = step.portRet; newPositions = step.newPositions; trades = step.trades;
          for (const t of trades) costUsd += t.costUsd;
        } else if (isIvSleeve(rawDoc)) {
          const cur = posBySym.get(rawDoc.symbol);
          const step = await ivForwardStep(rawDoc, params, acct.equity, cur?.weight ?? 0, cur?.entryPrice ?? 0, acct.lastStepTs);
          if (!step) { logger.log(`iv sleeve "${cand.name}": DVOL/bars unavailable, skipped`); continue; }
          stepTs = step.stepTs; portRet = step.portRet; newPositions = step.newPositions; trades = step.trades;
          for (const t of trades) costUsd += t.costUsd;
        } else if (isTrendBeta(rawDoc)) {
          // trend-beta trades ONE coin long-flat from the point-in-time SMA filter.
          const cur = posBySym.get(rawDoc.symbol);
          const step = await trendForwardStep(rawDoc, params, acct.equity, cur?.weight ?? 0, cur?.entryPrice ?? 0, acct.lastStepTs);
          if (!step) { logger.log(`trend sleeve "${cand.name}": bars unavailable, skipped`); continue; }
          stepTs = step.stepTs; portRet = step.portRet; newPositions = step.newPositions; trades = step.trades;
          for (const t of trades) costUsd += t.costUsd;
        } else if (isBlendSleeve(rawDoc)) {
          // 70/30 on-chain-overlay / BTC-trend blend: ONE coin at the combined
          // point-in-time blend weight (each leg computed independently, combined).
          const cur = posBySym.get(rawDoc.symbol);
          const step = await blendForwardStep(rawDoc, acct.equity, cur?.weight ?? 0, cur?.entryPrice ?? 0, acct.lastStepTs);
          if (!step) { logger.log(`blend sleeve "${cand.name}": bars/on-chain unavailable, skipped`); continue; }
          stepTs = step.stepTs; portRet = step.portRet; newPositions = step.newPositions; trades = step.trades;
          for (const t of trades) costUsd += t.costUsd;
        } else if (isOcSleeve(rawDoc) || isXSection(rawDoc)) {
          // FRAMEWORK READY: route to backtestOc/backtestXSection's forward signal
          // when these kinds are seeded. Not seeded today (failed the bootstrap
          // battery), so we skip rather than mis-trade them as DSL.
          logger.log(`paper-step: kind "${(rawDoc as { kind?: string }).kind}" forward-testing not yet enabled ("${cand.name}") — skipped`);
          continue;
        } else {
        // ---- DSL PATH (unchanged) ---------------------------------------------
        const doc = rawDoc as StrategyDoc;
        const candTf = doc.tf ?? cfg.tf;
        for (const sym of cfg.universe) {
          const bars = await getBars(sym, candTf);
          if (!bars) continue;
          const cur = posBySym.get(sym);
          const prevWeight = cur?.weight ?? 0;
          const prevPrice = cur?.entryPrice ?? 0;
          const prevDir = Math.sign(prevWeight);
          const t = targetWeight(doc, params, bars, prevDir, prevPrice);
          stepTs = Math.max(stepTs, t.lastTs);

          // mark-to-market on the bar we just closed
          if (prevWeight !== 0 && prevPrice > 0) {
            portRet += (prevWeight / nSym) * (t.lastClose / prevPrice - 1);
          }
          // funding accrued since last step
          if (bars.fundingT && bars.fundingR && acct.lastStepTs) {
            for (let fi = bars.fundingT.length - 1; fi >= 0; fi--) {
              const ft = bars.fundingT[fi];
              if (ft <= acct.lastStepTs) break;
              if (ft <= Date.now()) portRet -= (prevWeight / nSym) * bars.fundingR[fi];
            }
          }
          // rebalance to target with simulated fill
          const wTo = t.weight;
          if (Math.abs(wTo - prevWeight) > 0.02) {
            const slip = (SLIP_BPS[sym] ?? 4) / 10_000;
            const side = Math.sign(wTo - prevWeight);
            const fillPrice = t.lastClose * (1 + side * slip);
            const tradeCost = Math.abs(wTo - prevWeight) / nSym * costRate(sym);
            portRet -= tradeCost;
            costUsd += tradeCost * acct.equity;
            trades.push({ symbol: sym, ts: t.lastTs, weightFrom: prevWeight, weightTo: wTo, price: t.lastClose, fillPrice, costUsd: tradeCost * acct.equity });
          }
          newPositions.push({ symbol: sym, weight: Math.abs(wTo - prevWeight) > 0.02 ? wTo : prevWeight, entryPrice: t.lastClose });
        }
        } // end DSL path

        if (stepTs === 0) continue;
        const newEquity = acct.equity * (1 + portRet);

        // ---- kill-switch ----
        const daySnaps = await cx.query(api.paper.snapshots, { candidateId, sinceTs: stepTs - 86400_000 });
        const weekSnaps = await cx.query(api.paper.snapshots, { candidateId, sinceTs: stepTs - 7 * 86400_000 });
        const monthSnaps = await cx.query(api.paper.snapshots, { candidateId, sinceTs: stepTs - 30 * 86400_000 });
        const ddFrom = (snaps: { equity: number }[]) => {
          if (!snaps.length) return 0;
          const maxEq = Math.max(...snaps.map((s) => s.equity), newEquity);
          return newEquity / maxEq - 1;
        };
        let halted = false, haltReason: string | undefined;
        if (ddFrom(daySnaps) < cfg.killSwitch.dailyDD) { halted = true; haltReason = `daily DD ${(ddFrom(daySnaps) * 100).toFixed(1)}%`; }
        else if (ddFrom(weekSnaps) < cfg.killSwitch.weeklyDD) { halted = true; haltReason = `weekly DD ${(ddFrom(weekSnaps) * 100).toFixed(1)}%`; }
        else if (ddFrom(monthSnaps) < cfg.killSwitch.monthlyDD) { halted = true; haltReason = `monthly DD ${(ddFrom(monthSnaps) * 100).toFixed(1)}%`; }

        await cx.mutation(api.paper.applyStep, {
          candidateId, ts: stepTs, equity: newEquity, ret: portRet,
          halted: halted || undefined, haltReason,
          positions: halted ? newPositions.map((p) => ({ ...p, weight: 0 })) : newPositions,
          trades,
        });
        stepped++;

        if (halted) {
          await sendTelegram(`🛑 *finance-engine-v2 kill-switch*\n"${cand.name}" (${cand.stage}) halted: ${haltReason}\nEquity: $${newEquity.toFixed(0)}`);
          await cx.mutation(api.pipeline.addLesson, {
            source: cand.source, candidateId,
            text: `KILL-SWITCH in paper: "${cand.name}" halted (${haltReason}) after passing the full gauntlet. Live regime differs from validation.`,
          });
          if (cand.stage === "champion") {
            await cx.mutation(api.promotions.demoteChampion, { reason: `kill-switch: ${haltReason}` });
            await sendTelegram(`⚠️ Champion demoted + rolled back to previous champion.`);
          }
        }
      } catch (err) {
        logger.error(`paper step failed for ${cand.name}: ${err instanceof Error ? err.message : err}`);
      }
    }
    logger.log(`paper step: ${stepped}/${actives.length} strategies updated`);
    return { stepped };
}
