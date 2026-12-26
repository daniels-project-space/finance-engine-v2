
import { bootstrapSharpeCI, dsr } from "../stats";
import type { GateFloors } from "../types";
import { type OcSleeveDoc, type OcDaily, backtestOc, walkForwardOc } from "../onchainsleeve";
import type { GauntletReport, StageOutcome } from "./types";
import { downsampleCurve } from "./curves";
import { applyRiskTilt } from "./objective";

// =====================================================================
// ON-CHAIN TIMING GAUNTLET (adapted path for OcSleeveDoc). Single-coin on-chain
// valuation-timing sleeve = ONE daily stream, so S4 cross-symbol is SKIPPED;
// purged WF + DSR/bootstrap + sealed on the stream. SAME floor values; promotion
// routes through the book-marginal gate (its purpose: enter the book).
// =====================================================================
export interface OcInputs {
  doc: OcSleeveDoc;
  daily: OcDaily;
  dailySealed?: OcDaily;
  sealTs: number;
  floors: GateFloors;
  nTrialsTotal: number;
  log?: (msg: string) => void;
}

export function runGauntletOc(g: OcInputs): GauntletReport {
  const stages: StageOutcome[] = [];
  const metrics: GauntletReport["metrics"] = {};
  const curves: GauntletReport["curves"] = {};
  const t0 = () => Date.now();
  const { doc, daily, floors } = g;
  const ppy = 365;
  let portCarry: { t: number[]; ret: number[] } | undefined;
  const fail = (stage: string, reason: string, started: number, detail?: unknown): GauntletReport => {
    stages.push({ stage, passed: false, reason, detail, durationMs: Date.now() - started });
    return { passed: false, failedStage: stage, failedReason: reason, stages, metrics, curves, portfolioOos: portCarry };
  };

  const devEnd = (() => { let e = daily.t.length - 1; while (e > 0 && daily.t[e] >= g.sealTs) e--; return e; })();
  if (devEnd < 400) return fail("S0-static", `not enough pre-seal days (${devEnd})`, t0());
  stages.push({ stage: "S0-static", passed: true, durationMs: 0 });

  // ---- S3oc purged walk-forward on the on-chain-timing stream ---------------
  let started = t0();
  const wf = walkForwardOc(doc, daily, { trainMonths: 12, stepMonths: 4, endTs: g.sealTs });
  metrics.wfPooledSharpe = wf.pooledSharpe; metrics.wfPctPositive = wf.pctPositive; metrics.wfMaxDD = wf.pooledMaxDD;
  metrics.portOosSharpe = wf.pooledSharpe; metrics.portPctPositive = wf.pctPositive; metrics.portMaxDD = wf.pooledMaxDD;
  metrics.wfWorstMonth = wf.worstWindowRet;
  if (wf.pooledRet.length > 10) {
    const eq = new Float64Array(wf.pooledRet.length); let acc = 1;
    for (let i = 0; i < wf.pooledRet.length; i++) { acc *= 1 + wf.pooledRet[i]; eq[i] = acc; }
    curves.port = downsampleCurve(Array.from(wf.pooledT, Number), eq, 0, eq.length - 1, 240);
    portCarry = { t: Array.from(wf.pooledT, Number), ret: Array.from(wf.pooledRet, Number) };
  }
  if (wf.windows < 6) return fail("S3oc-walkforward", `only ${wf.windows} WF windows`, started, { windows: wf.windows });
  if (wf.pooledSharpe < floors.wfMinMeanSharpe) return fail("S3oc-walkforward", `OOS sharpe ${wf.pooledSharpe.toFixed(2)} < ${floors.wfMinMeanSharpe}`, started, { sharpe: wf.pooledSharpe });
  if (wf.pooledMaxDD < floors.wfMaxDD) return fail("S3oc-walkforward", `OOS maxDD ${(wf.pooledMaxDD * 100).toFixed(0)}%`, started, { maxDD: wf.pooledMaxDD });
  if (wf.pooledSharpe < floors.portMinSharpe) return fail("S4oc-portfolio", `oc OOS sharpe ${wf.pooledSharpe.toFixed(2)} < ${floors.portMinSharpe}`, started, { sharpe: wf.pooledSharpe });
  stages.push({ stage: "S3oc-walkforward", passed: true, durationMs: Date.now() - started, detail: { windows: wf.windows, sharpe: wf.pooledSharpe } });
  g.log?.(`S3oc pass oosSharpe=${wf.pooledSharpe.toFixed(2)} windows=${wf.windows}`);

  // ---- S5oc statistics (DSR + bootstrap) ------------------------------------
  started = t0();
  const oos = wf.pooledRet;
  const d = dsr(oos, 2, oos.length - 1, Math.max(g.nTrialsTotal, 10), ppy);
  metrics.dsr = d;
  if (d < floors.minDSR) return fail("S5oc-stats", `DSR ${d.toFixed(3)} < ${floors.minDSR} (deflated for ${g.nTrialsTotal} trials)`, started, { dsr: d });
  const boot = bootstrapSharpeCI(oos, 2, oos.length - 1, ppy);
  metrics.bootstrapP5 = boot.p5;
  if (boot.lo <= 0) return fail("S5oc-stats", `bootstrap 95% CI includes zero [${boot.lo.toFixed(2)}, ${boot.hi.toFixed(2)}]`, started, boot);
  stages.push({ stage: "S5oc-stats", passed: true, durationMs: Date.now() - started, detail: { dsr: d, bootstrap: boot } });
  g.log?.(`S5oc pass dsr=${d.toFixed(3)} ciLo=${boot.lo.toFixed(2)}`);

  // ---- S6oc sealed holdout --------------------------------------------------
  started = t0();
  if (g.dailySealed && g.dailySealed.t.length > 60) {
    const med = (key: string): number | undefined => { const v = wf.bestParamsByWindow.map((p) => p[key]).filter((x) => x !== undefined).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : undefined; };
    const sealedBt = backtestOc(doc, g.dailySealed, { zWin: med("zWin") ?? doc.zWin, thresh: med("thresh") ?? doc.thresh }, {});
    let s = 0, sq = 0, c = 0, eq = 1; for (let i = 2; i < sealedBt.ret.length; i++) { s += sealedBt.ret[i]; sq += sealedBt.ret[i] * sealedBt.ret[i]; c++; eq *= 1 + sealedBt.ret[i]; }
    const m = s / Math.max(1, c), sd = Math.sqrt(Math.max(0, sq / Math.max(1, c) - m * m));
    const sealedSharpe = sd > 1e-12 ? (m / sd) * Math.sqrt(365) : 0;
    metrics.composite = 0.6 * wf.pooledSharpe + 0.4 * sealedSharpe;
    if (sealedSharpe < floors.sealedMinSharpe) return fail("S6oc-sealed", `sealed oc sharpe ${sealedSharpe.toFixed(2)} < ${floors.sealedMinSharpe}`, started, { sharpe: sealedSharpe });
    if (eq - 1 <= 0) return fail("S6oc-sealed", `sealed return ${((eq - 1) * 100).toFixed(1)}% <= 0`, started, { ret: eq - 1 });
    stages.push({ stage: "S6oc-sealed", passed: true, durationMs: Date.now() - started, detail: { sharpe: sealedSharpe } });
    g.log?.(`S6oc pass sealed sharpe=${sealedSharpe.toFixed(2)}`);
  } else {
    metrics.composite = wf.pooledSharpe;
    stages.push({ stage: "S6oc-sealed", passed: true, durationMs: Date.now() - started, detail: { note: "no sealed window" } });
  }
  applyRiskTilt(metrics); // risk-managed ranking tilt — AFTER all pass/fail; no-op unless enabled
  return { passed: true, stages, metrics, bestParams: { zWin: doc.zWin, thresh: doc.thresh }, curves, portfolioOos: portCarry };
}
