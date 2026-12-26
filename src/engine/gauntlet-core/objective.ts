
import { monteCarlo } from "../montecarlo";
import type { GauntletReport } from "./types";

// ====================================================================
// RISK-MANAGED GENERATION OBJECTIVE (capability #4) — RANKING TILT ONLY.
// ====================================================================
// The composite is the RANKING score that orders survivors on the leaderboard,
// sets the bandit/ledger expectation, and STEERS which strategies get bred. It
// is NOT a gauntlet pass/fail gate (drawdown floors are enforced separately by
// `return fail(...)` inside each stage). To make generation actively HUNT for
// low-drawdown shapes — not merely tolerate them at a floor — we apply a bounded,
// monotonic multiplicative tilt to metrics.composite AFTER every pass/fail
// decision has already been made. A lower |maxDD| (higher Calmar) yields a
// bounded bonus; a higher |maxDD| a bounded penalty. Clamped so a clearly-better
// Sharpe still generally outranks a worse one — this is a TILT, not a takeover.
//
// Flag-gated + reversible: with riskObjective.enabled !== true the tilt is a
// no-op and composite is byte-identical to before. Set via setRiskObjective()
// (mirrors the setIcBias precedent in evolve.ts) from the pipeline once per run.
type RiskObjectiveCfg = { enabled: boolean; targetDD?: number; weight?: number; floor?: number; ceil?: number };
let RISK_OBJECTIVE: RiskObjectiveCfg | null = null;
/** Set (or clear) the risk-managed ranking objective. Pass null/{enabled:false}
 *  to restore the pure-Sharpe composite exactly. */
export function setRiskObjective(cfg: RiskObjectiveCfg | null | undefined): void {
  RISK_OBJECTIVE = cfg && cfg.enabled ? cfg : null;
}

/** Bounded, monotonic drawdown tilt applied to metrics.composite in place, right
 *  before each runGauntlet* returns a PASSING report. No-op unless the objective
 *  is enabled, the composite is a finite POSITIVE number (multiplying a <=0 score
 *  would invert ordering), and a drawdown field is present. Uses the deployed
 *  portfolio OOS maxDD when available (portMaxDD), else wfMaxDD, else fullMaxDD —
 *  all already in `metrics`; nothing is recomputed, so no look-ahead is possible.
 *
 *  factor = clamp(1 + weight * (targetDD - |maxDD|) / targetDD, floor, ceil)
 *  - |maxDD| == targetDD -> factor 1 (neutral)
 *  - lower |maxDD|       -> factor > 1 (bonus)  [never DECREASES the score]
 *  - higher |maxDD|      -> factor < 1 (penalty)
 *  clamped to [floor, ceil] (default [0.7, 1.15]) so the tilt is bounded and the
 *  ordering can never be pathologically inverted by the drawdown term alone. */
// ====================================================================
// MONTE-CARLO robustness diagnostic — NON-BINDING, computed AFTER pass/fail.
// Mirrors the setRiskObjective/applyRiskTilt pattern: a module-level config set
// once per run from the pipeline, and a helper that stationary-bootstraps the
// candidate's deployed OOS return stream into a distribution of outcomes, stashing
// a few summary numbers in `metrics`. It NEVER gates promotion (no `return fail`),
// changes no composite/DSR/floor — purely an honesty diagnostic the dashboard shows.
type MonteCarloCfg = { enabled: boolean; n?: number; blockMean?: number; seed?: number };
let MONTE_CARLO: MonteCarloCfg | null = null;
export function setMonteCarlo(cfg: MonteCarloCfg | null | undefined): void {
  MONTE_CARLO = cfg && cfg.enabled ? cfg : null;
}
export function attachMonteCarlo(metrics: GauntletReport["metrics"], oosRet: number[] | undefined, ppy: number): void {
  const cfg = MONTE_CARLO;
  if (!cfg || !cfg.enabled || !oosRet || oosRet.length < 120) return;
  const mc = monteCarlo(oosRet, { n: cfg.n ?? 2000, blockMean: cfg.blockMean ?? 15, ppy, seed: cfg.seed ?? 7 });
  metrics.mcMaxDDp50 = mc.maxDD.p50;
  metrics.mcMaxDDp05 = mc.maxDD.p5;
  metrics.mcFinalP50 = mc.finalMult.p50;
  metrics.mcFinalP05 = mc.finalMult.p5;
  metrics.mcPLoss = mc.pLoss;
}

export function applyRiskTilt(metrics: GauntletReport["metrics"]): void {
  const cfg = RISK_OBJECTIVE;
  if (!cfg || !cfg.enabled) return;
  const composite = metrics.composite;
  if (composite === undefined || !Number.isFinite(composite) || composite <= 0) return;
  const ddRaw = metrics.portMaxDD ?? metrics.wfMaxDD ?? metrics.fullMaxDD;
  if (ddRaw === undefined || !Number.isFinite(ddRaw)) return;
  const absDD = Math.abs(ddRaw);
  const targetDD = cfg.targetDD && cfg.targetDD > 1e-6 ? cfg.targetDD : 0.30;
  const weight = cfg.weight ?? 0.5;
  const floor = cfg.floor ?? 0.7;
  const ceil = cfg.ceil ?? 1.15;
  const shortfall = (targetDD - absDD) / targetDD; // >0 when DD is BETTER (smaller) than target
  const raw = 1 + weight * shortfall;
  const factor = Math.min(ceil, Math.max(floor, raw));
  metrics.composite = composite * factor;
}
