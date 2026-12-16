import { describe, expect, it } from "vitest";
import { scrollHints } from "../src/shell/menuScroll";

describe("menu scroll hints", () => {
  it("shows none when the list fits", () => {
    expect(scrollHints(0, 300, 300)).toEqual({ up: false, down: false });
  });
  it("shows only down at the top of an overflowing list", () => {
    expect(scrollHints(0, 300, 900)).toEqual({ up: false, down: true });
  });
  it("shows both in the middle and only up at the end (fractional position tolerated)", () => {
    expect(scrollHints(200, 300, 900)).toEqual({ up: true, down: true });
    expect(scrollHints(599.6, 300, 900)).toEqual({ up: true, down: false });
  });
});
