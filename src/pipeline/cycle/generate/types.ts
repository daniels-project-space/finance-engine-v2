import type { CombinationDoc } from "../../../engine/combination";
import type { XSectionDoc } from "../../../engine/xsection";
import type { IvSleeveDoc } from "../../../engine/ivsleeve";
import type { OcSleeveDoc } from "../../../engine/onchainsleeve";
import type { TrendBetaDoc } from "../../../engine/trendbeta";
import type { StrategyDoc } from "../../../engine/types";
import type { MutationHint } from "../../../engine/evolve";
import type { Arm } from "../../../engine/bandit";

export interface GenSummary { gp: number; fresh: number; llm: number; duplicates: number; queued: number; llmSkipped: string; ids: string[] }

export type Proposal = { doc: StrategyDoc | XSectionDoc | IvSleeveDoc | OcSleeveDoc | TrendBetaDoc | CombinationDoc; source: string; parentIds?: string[]; mechanism?: string; parentComposite?: number; expectedComposite?: number; wild?: boolean };

export type Parent = { doc: StrategyDoc; id: string; hint: MutationHint; composite: number; family: string; crossSym: number };

export interface BreedState {
  champion: { _id: unknown; name: string; composite?: number; hypothesis: string } | null;
  parents: Parent[];
  ledger: { mechanism: string; meanComposite?: number; compositeN: number }[];
  recipeArms: Arm[];
  epsilon: number;
  banditRng: () => number;
  ledgerMean: (mech: string) => number;
  globalMean: number;
  pickParent: () => Parent;
  seedBase: number;
}
