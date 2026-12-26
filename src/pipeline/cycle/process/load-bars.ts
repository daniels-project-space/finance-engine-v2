import { loadBars, attachOnchain } from "../../../lib/data";
import { PPY, type Bars } from "../../../engine/types";
import type { AppConfig } from "../../../lib/appConfig";
import type { StrategyDoc } from "../../../engine/types";
import type { Log } from "../types";

export async function loadDslGauntletBars(
  doc: StrategyDoc, cfg: AppConfig, log: Log,
): Promise<{ tf: string; ppy: number; primary: Bars; others: Bars[] }> {
  // per-strategy timeframe: data + thresholds follow the candidate's tf
  const tf = doc.tf ?? (cfg.tf as "1h");
  const ppy = PPY[tf] ?? 8760;
  let primary = await loadBars(cfg.primarySymbol, tf);
  if (!primary || primary.t.length < ppy * 2.2) throw new Error(`primary ${tf} bars missing/short — run ingest first`);
  // ON-CHAIN: attach forward-filled, lagged on-chain features to the primary so
  // strategies using mvrv/activeaddr/nvt/exnetflow/stablesupply can read them
  // (BTC/ETH-only coverage; no-op for other symbols). Gated by cfg.onchain.enabled.
  if (cfg.onchain?.enabled) primary = await attachOnchain(primary, cfg.primarySymbol);
  // S4 SUBSET CAP: the live universe is now ~24 perps, so validating the S4
  // cross-symbol loop against ALL of them would run ~23 per-symbol walk-forwards
  // per candidate and blow the 1700s gauntletTask ceiling. Cap S4 to a fixed
  // REPRESENTATIVE subset spanning large/mid cap (the S4 FLOOR values are
  // unchanged — only the count of symbols validated against). Members not in the
  // current universe are skipped. The full universe is still available for the
  // cross-sectional lane (which evaluates over all of it).
  const s4Subset = (cfg.crossSymbolSubset && cfg.crossSymbolSubset.length
    ? cfg.crossSymbolSubset
    : ["ETH/USDT", "SOL/USDT", "BNB/USDT", "XRP/USDT", "AVAX/USDT", "LINK/USDT", "DOGE/USDT"]
  ).filter((s) => s !== cfg.primarySymbol && cfg.universe.includes(s));
  log(`S4 cross-symbol subset (${s4Subset.length}): ${s4Subset.join(", ")}`);
  const others: Bars[] = [];
  for (const sym of s4Subset) {
    const b = await loadBars(sym, tf);
    if (b && b.t.length > ppy * 1.7) others.push(b);
  }
  // cross-timeframe generalization vote: one step away from the native tf
  const altTf = tf === "1h" ? "4h" : "1h";
  const primaryAlt = await loadBars(cfg.primarySymbol, altTf);
  if (primaryAlt && primaryAlt.t.length > (PPY[altTf] ?? 8760) * 1.7) others.push(primaryAlt);
  return { tf, ppy, primary, others };
}
