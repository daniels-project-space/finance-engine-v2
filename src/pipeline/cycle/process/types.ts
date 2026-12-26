export interface ProcessResult { passed: boolean; stage?: string; composite?: number }

/** In-memory accumulator for the batch-level Reality Check (Feature 3, shadow)
 *  AND the Wave-2 diversification book (Feature A). Each entry is the deployed-
 *  portfolio OOS return stream (with its timestamp axis) of an S4+ survivor. */
export type ShadowOosCollector = { candidateId: string; name: string; t: number[]; ret: number[] }[];

export interface ProcessOpts {
  /** when present, S4+ survivors push their portfolio OOS returns for batch RC */
  shadowCollector?: ShadowOosCollector;
}
