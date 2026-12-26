
import type { Bars, GateFloors, StrategyDoc } from "../types";

export interface StageOutcome {
  stage: string;
  passed: boolean;
  reason?: string;
  detail?: unknown;
  durationMs: number;
}

export interface Curve { t: number[]; eq: number[] }


export interface GauntletReport {
  passed: boolean;
  failedStage?: string;
  failedReason?: string;
  stages: StageOutcome[];
  bestParams?: Record<string, number>;
  /** downsampled equity paths for the dashboard */
  curves?: { full?: Curve; wf?: Curve; port?: Curve };
  metrics: {
    trainSharpe?: number;
    wfPooledSharpe?: number;
    wfPctPositive?: number;
    wfWorstMonth?: number;
    wfMaxDD?: number;
    fullSharpe?: number;
    fullSortino?: number;
    fullMaxDD?: number;
    fullCagr?: number;
    winRate?: number;
    fullTrades?: number;
    exposure?: number;
    dsr?: number;
    permutationP?: number;
    bootstrapP5?: number;
    crossSymbolPositive?: number;
    /** deployed equal-weight portfolio across the universe, all returns OOS */
    portOosSharpe?: number;
    portPctPositive?: number;
    portMaxDD?: number;
    composite?: number;
    // ---- SHADOW-RIGOR metrics (computed, NOT bound as gates) ----
    /** Feature 1: probability of backtest overfitting (CSCV/PBO) on the tuner's configs */
    pbo?: number;
    /** Feature 1: true if PBO proxy (single-strategy perturbations) was used */
    pboProxy?: boolean;
    /** Feature 1: purged+embargoed walk-forward pooled OOS Sharpe (leakage-cleaned) */
    wfPurgedSharpe?: number;
    /** Feature 2: parameter-stability / plateau score in [0,1] */
    paramStability?: number;
    /** Feature 4: per-regime annualized Sharpe of the deployed portfolio OOS returns */
    regimeSharpes?: Record<string, number>;
    /** Feature 4: min Sharpe across well-populated regimes */
    regimeMinSharpe?: number;
    /** Feature 4: >80% of positive PnL came from one regime */
    pnlConcentration?: boolean;
    // ---- WAVE-2 SHADOW metrics (computed, NOT bound as gates) ----
    /** Feature B: capacity in USD — max AUM where net Sharpe >= the floor */
    capacityUsd?: number;
    /** Feature B: net Sharpe at the reference AUM (default $100k) after sqrt-impact */
    impactAdjustedSharpe?: number;
    /** Feature B: frictionless (base-cost) Sharpe used as the capacity baseline */
    capFrictionlessSharpe?: number;
    /** Feature A: marginal book-Sharpe lift of this candidate vs the current book
     *  (filled at the BATCH level in process.ts, not here; placeholder) */
    marginalBookSharpe?: number;
    /** Feature A: max pairwise corr of this candidate to current book members */
    maxBookCorr?: number;
    /** Feature A: shadow flag — would this candidate be admitted to the book? */
    bookQualifies?: boolean;
    // ---- WAVE-3a SHADOW: signal-IC research ----
    /** mean IC-IR of the signals this candidate actually uses (predictive power proxy) */
    signalIC?: number;
    /** per-used-signal IC-IR over the dev (pre-seal) period */
    signalICByName?: Record<string, number>;
    /** IC label horizon (bars) used for the shadow-IC metric */
    signalICHorizon?: number;
    /** shadow would-fail flags (logged only, never bind promotion) */
    shadowWouldFail?: string[];
    // ---- MONTE-CARLO diagnostics (stationary-bootstrap; computed, NEVER bind) ----
    /** median worst-drawdown across resampled histories (the typical bad path) */
    mcMaxDDp50?: number;
    /** 5th-percentile worst-drawdown — the 1-in-20 bad case to be prepared for */
    mcMaxDDp05?: number;
    /** median terminal growth-of-$1 across resampled histories */
    mcFinalP50?: number;
    /** 5th-percentile terminal growth-of-$1 (bad-but-plausible) */
    mcFinalP05?: number;
    /** probability the strategy ends the horizon at a net loss */
    mcPLoss?: number;
  };
  /** deployed-portfolio OOS return stream for batch-level Reality Check (Feature 3); not persisted as-is */
  portfolioOos?: { t: number[]; ret: number[] };
}
export interface GauntletInputs {
  doc: StrategyDoc;
  /** primary symbol bars (the evolution symbol) */
  primary: Bars;
  /** other universe symbols for the generalization gate */
  others: Bars[];
  sealTs: number;       // data >= sealTs is NEVER touched by S2–S5b
  floors: GateFloors;
  nTrialsTotal: number; // total candidates ever evaluated (for DSR deflation)
  log?: (msg: string) => void;
  /** SHADOW-RIGOR config: compute the extra honesty metrics (never binding).
   *  Omit or {enabled:false} to skip the extra compute entirely. */
  shadowRigor?: ShadowRigorConfig;
  /** CALIBRATION PASS binding config. These CHANGE pass/fail (unlike shadowRigor).
   *  Omit => all default OFF (legacy behavior). */
  binding?: BindingConfig;
}

/** CALIBRATION PASS: gates that NOW change pass/fail (Daniel-approved bindings). */
export interface BindingConfig {
  /** S3/S4 use walkForwardPurged (purge+embargo) instead of the leaky walkForward. */
  purgedWf?: boolean;
  /** reject at/after S5 when CSCV PBO >= pboMax. */
  pbo?: { bind: boolean; max: number; blocks?: number };
  /** reject when a well-populated regime is broken or PnL is regime-concentrated. */
  regime?: { bind: boolean; minObs: number; minSharpe: number; maxPnlConcentration: number };
}

export interface ShadowRigorConfig {
  enabled?: boolean;        // default true when the object is present
  pboBlocks?: number;       // CSCV blocks (default 10)
  pboWarnAt?: number;       // would-fail if pbo >= this (default 0.5)
  stabilityWarnAt?: number; // would-fail if stability < this (default 0.4)
  regimeMinObs?: number;    // min obs for a regime bucket to count (default 30)
  /** would-fail if any well-populated regime Sharpe < this (default 0) */
  regimeMinSharpeWarnAt?: number;
  /** WAVE-2 Feature B: capacity/impact (shadow). Omit/{enabled:false} to skip. */
  capacity?: {
    enabled?: boolean;
    k?: number;
    capFloorFrac?: number;
    capFloorAbs?: number;
    refAumUsd?: number;
    advWindow?: number;
  };
}
