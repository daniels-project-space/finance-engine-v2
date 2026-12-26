// result shape every kind-specific forward step returns, fed to the SAME paper
// P&L / kill-switch / applyStep accounting as the DSL path.
export interface ForwardStep {
  stepTs: number;
  portRet: number;
  newPositions: { symbol: string; weight: number; entryPrice?: number }[];
  trades: { symbol: string; ts: number; weightFrom: number; weightTo: number; price: number; fillPrice: number; costUsd: number; note?: string }[];
}
