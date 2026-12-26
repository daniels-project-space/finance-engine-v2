
import { mulberry32 } from "../stats";
import { validateStrategy } from "../dsl";
import type { Expr, StrategyDoc } from "../types";
import { clone, capParams, foldMissingParams, type AnyNode } from "./params";
import { isBreedable } from "./mutate";

export function crossoverStrategies(a: StrategyDoc, b: StrategyDoc, seed: number): StrategyDoc {
  const rng = mulberry32(seed);
  if (!isBreedable(a)) return isBreedable(b) ? clone(b) : clone(a); // non-DSL parent: can't cross, pass a breedable one through
  if (!isBreedable(b)) return clone(a);                            // non-DSL donor: nothing to cross in, keep a
  for (let attempt = 0; attempt < 8; attempt++) {
    const doc = clone(a);
    doc.name = `xo_${seed.toString(36)}`;
    if (doc.params == null || typeof doc.params !== "object") doc.params = {};
    // take entry from a, exit from b (or filter swap)
    const donor = clone(b);
    // merge params: rename donor params to avoid collisions
    const rename: Record<string, string> = {};
    for (const [k, p] of Object.entries(donor.params ?? {})) {
      const nk = `x_${k}`.slice(0, 24);
      rename[k] = nk;
      doc.params[nk] = p;
    }
    const renamed = (e: Expr): Expr => {
      const n = clone(e) as unknown as AnyNode;
      const walk = (m: AnyNode) => {
        if (m.op === "param") m.name = rename[m.name as string] ?? m.name;
        for (const k of ["src", "period", "a", "b"]) if (m[k]) walk(m[k] as AnyNode);
      };
      walk(n);
      return n as unknown as Expr;
    };
    if (rng() < 0.5) doc.longExit = renamed(donor.longExit);
    else doc.longEntry = { op: "and", a: doc.longEntry, b: renamed(donor.longEntry) };
    doc.shortEntry = undefined; doc.shortExit = undefined;
    const all = doc.params;
    doc.params = capParams(all);
    const folded = foldMissingParams(doc, all);
    folded.hypothesis = `Crossover of [${a.name}] and [${b.name}]: ${a.hypothesis.slice(0, 80)} + ${b.hypothesis.slice(0, 80)}`;
    if (validateStrategy(folded).length === 0) return folded;
  }
  return clone(a);
}
