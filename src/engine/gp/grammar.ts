
import type { Expr, ParamSpec } from "../types";
import { pick, randInt, freshParam, pickCryptoFamily, SMOOTHERS, NORMALIZERS, type Rng } from "./rng";

// ---------- numeric feature generators (the indicator grammar) ----------
export function genFeature(rng: Rng, params: Record<string, ParamSpec>, depth: number): Expr {
  const close: Expr = { op: "price", field: "close" };
  const choice = rng();
  if (depth > 2 || choice < 0.2) {
    // smoothed price
    return { op: pick(rng, SMOOTHERS), src: close, period: freshParam(params, 5, 100, randInt(rng, 10, 50)) };
  }
  if (choice < 0.35) {
    // normalized momentum: zscore/pctrank of ROC
    const mom: Expr = { op: "roc", src: close, period: freshParam(params, 2, 60, randInt(rng, 5, 30)) };
    return { op: pick(rng, ["zscore", "pctrank"] as const), src: mom, period: freshParam(params, 20, 200, randInt(rng, 50, 100)) };
  }
  if (choice < 0.5) {
    // volatility feature: ATR ratio or stdev pctrank
    if (rng() < 0.5) {
      const a: Expr = { op: "atr", src: close, period: freshParam(params, 5, 50, 14) };
      return { op: "div", a, b: { op: pick(rng, SMOOTHERS), src: close, period: { op: "const", value: 20 } } };
    }
    return { op: "pctrank", src: { op: "stdev", src: close, period: freshParam(params, 10, 100, 30) }, period: { op: "const", value: 100 } };
  }
  if (choice < 0.65) {
    // trend strength: normalized regression slope
    return { op: "slope", src: close, period: freshParam(params, 10, 120, randInt(rng, 20, 60)) };
  }
  if (choice < 0.8) {
    // channel position: (close - lowest) / (highest - lowest) — Stoch-like, composed
    const n = freshParam(params, 10, 150, randInt(rng, 20, 80));
    const hi: Expr = { op: "highest", src: { op: "price", field: "high" }, period: n };
    const lo: Expr = { op: "lowest", src: { op: "price", field: "low" }, period: n };
    return { op: "div", a: { op: "sub", a: close, b: lo }, b: { op: "max2", a: { op: "sub", a: hi, b: lo }, b: { op: "const", value: 1e-9 } } };
  }
  if (choice < 0.85) {
    // volume-confirmed flow: zscore of volume
    return { op: "zscore", src: { op: "price", field: "volume" }, period: freshParam(params, 20, 200, 50) };
  }
  if (choice < 0.92) {
    // WAVE-3a crypto-native feature: a normalized read of funding dynamics /
    // basis / OI / positioning. These are pre-derived per bar (funding-roc/z/accel/
    // mom) or raw last-known (basis/oi/lsr); normalize raw ones for scale-freedom.
    return genCryptoFeature(rng, params);
  }
  // composed: feature-of-feature (the novel-indicator path)
  const inner = genFeature(rng, params, depth + 1);
  return { op: pick(rng, NORMALIZERS), src: inner, period: freshParam(params, 14, 150, randInt(rng, 20, 60)) };
}

// WAVE-3a: crypto-native numeric features. Funding-dynamics inputs are already
// derived (roc/zscore/accel/mom), so they can be used directly or lightly
// normalized; basis/oi/lsr are raw series, normalized for scale-freedom.
export function genCryptoFeature(rng: Rng, params: Record<string, ParamSpec>): Expr {
  // CALIBRATION PASS: the leaf FAMILY is chosen IC-weighted (uniform if no bias);
  // the within-family expression detail is rolled exactly as before.
  const family = pickCryptoFamily(rng);
  if (family === "funding") {
    const c = rng();
    if (c < 0.4) return { op: "fundzscore" };                     // funding crowding extremity (already z)
    if (c < 0.65) return { op: "fundroc" };                       // funding momentum (Δf)
    if (c < 0.82) return { op: "fundaccel" };                     // funding acceleration
    return { op: "fundmom" };                                     // cumulative carry pressure
  }
  if (family === "basis") {
    // basis dynamics: zscore/roc of perp-spot basis (carry mean-reversion)
    const raw: Expr = { op: "basis" };
    return rng() < 0.5
      ? { op: "zscore", src: raw, period: freshParam(params, 24, 240, randInt(rng, 48, 120)) }
      : { op: "roc", src: raw, period: freshParam(params, 6, 96, randInt(rng, 12, 48)) };
  }
  if (family === "oi") {
    // open-interest dynamics: zscore or roc of OI (positioning build/flush)
    const raw: Expr = { op: "oi" };
    return rng() < 0.5
      ? { op: "zscore", src: raw, period: freshParam(params, 24, 300, randInt(rng, 48, 168)) }
      : { op: "roc", src: raw, period: freshParam(params, 6, 96, randInt(rng, 12, 48)) };
  }
  // taker long/short positioning, normalized
  return { op: "zscore", src: { op: "lsr" }, period: freshParam(params, 24, 240, randInt(rng, 48, 120)) };
}

// ---------- boolean trigger generators ----------
export function genTrigger(rng: Rng, params: Record<string, ParamSpec>): Expr {
  const close: Expr = { op: "price", field: "close" };
  const kind = rng();
  if (kind < 0.12) {
    // funding/carry trigger: act against crowded positioning. WAVE-3a: sometimes
    // trigger on funding DYNAMICS (z-score extremity / acceleration) or basis,
    // which lead spot funding extremes.
    const flavor = rng();
    if (flavor < 0.35) {
      // funding z-score crowding extreme (already normalized — threshold in sd units)
      const z = freshParam(params, 1, 3, 2, false);
      return rng() < 0.5
        ? { op: "lt", a: { op: "fundzscore" }, b: { op: "neg", a: z } }
        : { op: "gt", a: { op: "fundzscore" }, b: z };
    }
    if (flavor < 0.55) {
      // basis dislocation: enter when perp trades rich/cheap vs spot
      const bth = freshParam(params, 0.0005, 0.01, 0.002, false);
      return rng() < 0.5
        ? { op: "gt", a: { op: "basis" }, b: bth }
        : { op: "lt", a: { op: "basis" }, b: { op: "neg", a: bth } };
    }
    const th = freshParam(params, 0.0001, 0.001, 0.0003, false);
    return rng() < 0.5
      ? { op: "lt", a: { op: "funding" }, b: { op: "neg", a: th } }
      : { op: "gt", a: { op: "funding" }, b: th };
  }
  if (kind < 0.3) {
    // MA cross
    const fast: Expr = { op: pick(rng, SMOOTHERS), src: close, period: freshParam(params, 3, 40, randInt(rng, 5, 20)) };
    const slow: Expr = { op: pick(rng, SMOOTHERS), src: close, period: freshParam(params, 30, 300, randInt(rng, 50, 150)) };
    return { op: "crossover", a: fast, b: slow };
  }
  if (kind < 0.55) {
    // breakout: close > highest(high, n) lagged 1
    const n = freshParam(params, 10, 200, randInt(rng, 20, 100));
    const hh: Expr = { op: "lag", src: { op: "highest", src: { op: "price", field: "high" }, period: n }, period: { op: "const", value: 1 } };
    return { op: "gt", a: close, b: hh };
  }
  if (kind < 0.8) {
    // threshold on a generated feature
    const f = genFeature(rng, params, 0);
    const th = freshParam(params, -2, 2, Number((rng() * 2 - 0.5).toFixed(2)), false);
    return rng() < 0.5 ? { op: "gt", a: f, b: th } : { op: "lt", a: f, b: th };
  }
  // mean reversion: zscore < -k
  const z: Expr = { op: "zscore", src: close, period: freshParam(params, 20, 120, 50) };
  const k = freshParam(params, 0.5, 3, 1.5, false);
  return { op: "lt", a: z, b: { op: "neg", a: k } };
}

export function genFilter(rng: Rng, params: Record<string, ParamSpec>): Expr {
  const close: Expr = { op: "price", field: "close" };
  if (rng() < 0.2) {
    // anti-crowding gate: only trade when funding is below a crowd threshold.
    // WAVE-3a: sometimes gate on funding crowding z-score or an OI-expansion
    // regime (rising OI = real positioning behind the move) instead.
    const g = rng();
    if (g < 0.4) return { op: "lt", a: { op: "fundzscore" }, b: freshParam(params, 0.5, 2.5, 1.5, false) };
    if (g < 0.7) return { op: "gt", a: { op: "roc", src: { op: "oi" }, period: freshParam(params, 12, 96, 48) }, b: { op: "const", value: 0 } };
    return { op: "lt", a: { op: "funding" }, b: freshParam(params, 0.0001, 0.0008, 0.0003, false) };
  }
  if (rng() < 0.5) {
    // regime: price above/below long MA
    const ma: Expr = { op: "sma", src: close, period: freshParam(params, 100, 400, 200) };
    return { op: "gt", a: close, b: ma };
  }
  if (rng() < 0.55) {
    // CHOP-PROTECTION gate: trade only when the market is genuinely TRENDING (not
    // sideways/whipsawing). The canonical anti-whipsaw filters.
    const cg = rng();
    if (cg < 0.4) {
      // ADX > threshold: trend STRENGTH present (sit out chop)
      const period = freshParam(params, 7, 30, 14);
      return { op: "gt", a: { op: "adx", src: close, period }, b: freshParam(params, 18, 35, 25, false) };
    }
    if (cg < 0.75) {
      // Kaufman efficiency ratio > threshold: directional efficiency (clean trend)
      const period = freshParam(params, 10, 60, 20);
      return { op: "gt", a: { op: "effratio", src: close, period }, b: freshParam(params, 0.25, 0.6, 0.4, false) };
    }
    // Choppiness index BELOW threshold: not sideways
    const period = freshParam(params, 10, 30, 14);
    return { op: "lt", a: { op: "choppiness", src: close, period }, b: freshParam(params, 38, 60, 50, false) };
  }
  // vol regime: ATR pctrank below a cap (avoid chaos) or above a floor (need movement)
  const volRank: Expr = { op: "pctrank", src: { op: "atr", src: close, period: { op: "const", value: 14 } }, period: { op: "const", value: 150 } };
  const th = freshParam(params, 0.1, 0.9, 0.5, false);
  return rng() < 0.5 ? { op: "lt", a: volRank, b: th } : { op: "gt", a: volRank, b: th };
}

export function genExit(rng: Rng, params: Record<string, ParamSpec>, entry: Expr): Expr {
  const close: Expr = { op: "price", field: "close" };
  const kind = rng();
  if (kind < 0.4) {
    // opposite MA relationship
    const ma: Expr = { op: pick(rng, SMOOTHERS), src: close, period: freshParam(params, 10, 100, 30) };
    return { op: "lt", a: close, b: ma };
  }
  if (kind < 0.7) {
    // channel exit: close < lowest(low, n) lagged
    const n = freshParam(params, 5, 80, 20);
    const ll: Expr = { op: "lag", src: { op: "lowest", src: { op: "price", field: "low" }, period: n }, period: { op: "const", value: 1 } };
    return { op: "lt", a: close, b: ll };
  }
  // momentum fade: roc < 0
  return { op: "lt", a: { op: "roc", src: close, period: freshParam(params, 3, 40, 10) }, b: { op: "const", value: 0 } };
}
