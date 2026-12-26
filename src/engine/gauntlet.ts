// The promotion gauntlet. Single mandatory pipeline with ABSOLUTE floors —
// the fix for the old engine's fatal flaw (champion-relative 2-of-3 promotion
// of negative-Sharpe strategies). Every stage can kill; every kill produces a
// lesson string the evolution loop learns from.
//
// Stage order (cheap → expensive):
//   S0 static  → S2 train fit → S3 walk-forward (re-tuning) → S4 cross-symbol
//   → S5 statistics (DSR, permutation, bootstrap) → S5b stress → done.
// S1 novelty/penalty and S6 sealed-holdout one-shot need DB state, so they
// live in the Trigger task; S6 calls evaluateSealed() here for the math.
// All stages S2–S5b operate ONLY on data strictly before sealDate.
//
// Implementation lives in ./gauntlet-core/*; this file preserves the historical import path.

export { maxIndicatorLookback } from "./gauntlet-core/lookback";
export type { StageOutcome, Curve, GauntletReport, GauntletInputs, BindingConfig, ShadowRigorConfig } from "./gauntlet-core/types";
export { downsampleCurve } from "./gauntlet-core/curves";
export { setRiskObjective, setMonteCarlo } from "./gauntlet-core/objective";
export { mergePortfolio, seriesStats, optsFor } from "./gauntlet-core/stats";
export { runGauntlet } from "./gauntlet-core/dsl";
export { evaluateSealed } from "./gauntlet-core/sealed";
export { runGauntletXSection, type XSectionInputs } from "./gauntlet-core/xsection";
export { runGauntletIv, type IvInputs } from "./gauntlet-core/iv";
export { runGauntletOc, type OcInputs } from "./gauntlet-core/onchain";
export { medianParams, sliceBars } from "./gauntlet-core/helpers";
export { runGauntletTrend, type TrendInputs } from "./gauntlet-core/trend";
export { runGauntletCombination, type CombinationInputs } from "./gauntlet-core/combination";
