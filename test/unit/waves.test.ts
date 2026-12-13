import { describe, expect, it } from "vitest";
import { analyzeGraph, conflictRisks } from "../../src/scheduler/waves.ts";

describe("analyzeGraph", () => {
  it("computes topological waves", () => {
    const g = analyzeGraph([
      { id: "S-3", depends_on: ["S-1", "S-2"] },
      { id: "S-1" },
      { id: "S-2" },
      { id: "S-4", depends_on: ["S-3", "S-1"] },
    ]);
    expect(g.waves).toEqual([["S-1", "S-2"], ["S-3"], ["S-4"]]);
  });

  it("reports cycles, including stories blocked behind them", () => {
    const g = analyzeGraph([
      { id: "A", depends_on: ["B"] },
      { id: "B", depends_on: ["A"] },
      { id: "C", depends_on: ["B"] },
      { id: "D" },
    ]);
    expect(g.waves).toEqual([]);
    expect(g.cycle).toEqual(["A", "B", "C"]);
  });

  it("reports dangling refs and duplicates", () => {
    const g = analyzeGraph([{ id: "A", depends_on: ["Z"] }, { id: "A" }]);
    expect(g.dangling).toEqual([{ story: "A", missing: "Z" }]);
    expect(g.duplicates).toEqual(["A"]);
    expect(g.waves).toEqual([]);
  });

  it("tolerates repeated dependencies", () => {
    expect(analyzeGraph([{ id: "A" }, { id: "B", depends_on: ["A", "A"] }]).waves).toEqual([["A"], ["B"]]);
  });
});

describe("conflictRisks", () => {
  it("flags overlapping areas without a dependency path", () => {
    const risks = conflictRisks([
      { id: "A", areas: ["src/auth/"] },
      { id: "B", areas: ["src/auth/reset.ts"] },
      { id: "C", areas: ["src/auth/"], depends_on: ["B"] },
      { id: "D", areas: ["src/ui/"] },
    ]);
    expect(risks).toEqual([
      { a: "A", b: "B", areas: ["src/auth/"] },
      { a: "A", b: "C", areas: ["src/auth/"] },
    ]);
  });
});
