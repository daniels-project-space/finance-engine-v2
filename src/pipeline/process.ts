// Shared pipeline logic — the SAME code runs in Trigger.dev tasks and in
// local/manual kickoff scripts, so cloud and manual cycles are identical.
// Implementation lives in ./cycle/*; this file preserves the historical import path.

export type { Log } from "./cycle/types";
export { getAppConfig } from "./cycle/config";
export { iterateLineage, type IterationResult } from "./cycle/iterate";
export { generateBatch, type GenSummary } from "./cycle/generate/batch";
export {
  processCandidate,
  type ProcessResult,
  type ShadowOosCollector,
  type ProcessOpts,
} from "./cycle/process/dsl";
export { runRealityCheckBatch, type RealityCheckBatchResult } from "./cycle/rigor/reality-check";
export { runBookBatch, type BookBatchResult } from "./cycle/book/batch";
