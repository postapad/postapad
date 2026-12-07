import { describe, expect, it } from "vitest";
import { acceptTarget } from "./suggestions";

describe("acceptTarget (Alt+Enter)", () => {
  it("takes a valid inline suggestion first", () => {
    expect(acceptTarget({ id: "a", stale: false }, { id: "t" })).toBe("a");
  });
  it("falls through to the pending title when the inline suggestion is stale", () => {
    expect(acceptTarget({ id: "a", stale: true }, { id: "t" })).toBe("t");
  });
  it("takes the title when nothing is shown, and nothing when there is no title", () => {
    expect(acceptTarget(null, { id: "t" })).toBe("t");
    expect(acceptTarget({ id: "a", stale: true }, null)).toBeNull();
  });
});
