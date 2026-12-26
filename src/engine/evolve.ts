// Genetic programming over DSL expression trees.
// This is where novel indicators come from: composition of mathematical
// primitives (zscore-of-slope, pctrank-of-ATR-ratio, ...) searched at scale,
// then forced through the gauntlet. Deterministic given a seed.
//
// Implementation lives in ./gp/*; this file preserves the historical import path.

export { setIcBias, getIcBias, type CryptoLeafFamily } from "./gp/rng";
export { mechanismFirstStrategy, mechanismKeys, randomStrategy } from "./gp/generate";
export {
  mutateStrategy,
  recipeOf,
  MUTATION_OPS,
  type MutationHint,
  type MutationOp,
  type BanditOpts,
} from "./gp/mutate";
export { crossoverStrategies } from "./gp/crossover";
export { foldMissingParams } from "./gp/params";
