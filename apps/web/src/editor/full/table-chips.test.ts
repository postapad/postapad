import { describe, expect, it } from "vitest";
import { cellChips } from "./table-chips";
import { edgeScrollStep } from "../chip-objects";

const ID = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const ctx = {
  labels: [{ name: "중요", color: "red" }],
  resolve: Object.assign(() => "ok" as const, { title: () => "Plan" }),
};

describe("cellChips", () => {
  it("draws a defined label and leaves undefined brackets alone", () => {
    const t = "a [중요] [other]";
    const c = cellChips(t, ctx);
    expect(c).toHaveLength(1);
    expect(t.slice(c[0]!.from, c[0]!.to)).toBe("[중요]");
    expect(c[0]!.text).toBe("중요");
    expect(c[0]!.cls).toContain("cm-md-label-red");
  });
  it("draws a resolved label with its ~~ pair", () => {
    const t = "~~[중요]~~ x";
    const c = cellChips(t, ctx);
    expect(t.slice(c[0]!.from, c[0]!.to)).toBe("~~[중요]~~");
    expect(c[0]!.cls).toContain("cm-md-label-done");
  });
  it("draws a link by its text (escaped pipe in a cell) or by the target's title", () => {
    const a = cellChips(`x [[${ID}|링크]]`, ctx);
    expect(a[0]!.text).toBe("링크");
    const b = cellChips(`[[${ID}]]`, ctx);
    expect(b[0]!.text).toBe("Plan");
  });
  it("keeps a textless link's source when no title is known", () => {
    expect(cellChips(`[[${ID}]]`, { labels: [], resolve: () => "ok" })).toEqual([]);
  });
});

describe("edgeScrollStep", () => {
  it("is zero in the middle and grows toward the edges", () => {
    expect(edgeScrollStep(300, 0, 600)).toBe(0);
    expect(edgeScrollStep(5, 0, 600)).toBeLessThan(0);
    expect(edgeScrollStep(595, 0, 600)).toBeGreaterThan(0);
    expect(Math.abs(edgeScrollStep(-50, 0, 600))).toBeGreaterThanOrEqual(
      Math.abs(edgeScrollStep(10, 0, 600)),
    );
  });
});
