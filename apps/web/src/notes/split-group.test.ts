import { describe, expect, it } from "vitest";
import { splitGroup } from "./split-command";

describe("splitGroup", () => {
  it("keeps the group, or makes a subgroup named after the note", () => {
    expect(splitGroup("work", "Plan", "same")).toBe("work");
    expect(splitGroup("work", "Plan", "subgroup")).toBe("work/Plan");
    expect(splitGroup("", "A/B: c", "subgroup")).toBe("A-B- c");
  });
});
