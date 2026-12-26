// Live paper trading: hourly step for every incubating strategy + the champion.
// Pure simulation with realistic fills (slippage + fees + funding), designed so
// the fill function swaps for a real exchange connector (testnet, then live)
// without touching the accounting.
//
// Implementation lives in ../paper/*; this file preserves the Trigger.dev export.

import { schedules } from "@trigger.dev/sdk";
import { runPaperStep } from "../paper/task";

export const paperStep = schedules.task({
  id: "paper-step",
  cron: "12 * * * *",
  machine: "small-2x",
  maxDuration: 1500,
  run: runPaperStep,
});
