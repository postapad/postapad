import { describe, expect, it } from "vitest";
import { noteOutline } from "@postapad/core";
import { activeHeading, headingLink, indentSteps } from "../src/panels/outline/model";

const items = noteOutline("# A\n\n## B\n\n## C\n\n### D\n\n# E\n");

describe("outline model", () => {
  it("finds the heading the caret is under", () => {
    expect(activeHeading([], 0)).toBe(-1);
    expect(activeHeading(items, 0)).toBe(0);
    expect(activeHeading(items, items[2]!.from - 1)).toBe(1);
    expect(activeHeading(items, items[2]!.from)).toBe(2);
    expect(activeHeading(items, 10_000)).toBe(4);
    expect(activeHeading(noteOutline("text\n# H\n"), 2)).toBe(-1);
  });

  it("indents by nesting, also when levels are skipped or the note starts deep", () => {
    expect(indentSteps(items)).toEqual([0, 1, 1, 2, 0]);
    expect(indentSteps(noteOutline("### x\n# y\n#### z\n"))).toEqual([0, 0, 1]);
  });

  it("writes the link with an escaped anchor and the text", () => {
    const id = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
    const [item] = noteOutline("# Plan [v2] | draft\n");
    expect(headingLink(id, item!)).toBe(
      String.raw`[[${id}#Plan \[v2\] \| draft|Plan \[v2\] | draft]]`,
    );
  });
});
