import { describe, expect, it } from "vitest";
import { parseGoal } from "./GoalCard";
import { sparklinePoints } from "./Sparkline";

describe("parseGoal", () => {
  it("accepts integers 1..10000 only", () => {
    expect(parseGoal(" 5 ")).toBe(5);
    expect(parseGoal("10000")).toBe(10000);
    for (const bad of ["", "0", "10001", "2.5", "-1", "abc"]) expect(parseGoal(bad)).toBeNull();
  });
});
describe("sparklinePoints", () => {
  it("draws a flat baseline for zero edits and scales to the maximum otherwise", () => {
    expect(
      new Set(
        sparklinePoints([0, 0, 0])
          .split(" ")
          .map((p) => p.split(",")[1]),
      ).size,
    ).toBe(1);
    const ys = sparklinePoints([0, 4])
      .split(" ")
      .map((p) => Number(p.split(",")[1]));
    expect(ys[0]).toBeGreaterThan(ys[1]!);
  });
});
