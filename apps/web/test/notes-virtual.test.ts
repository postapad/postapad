import { describe, expect, it } from "vitest";
import { navigateIndex, revealOffset, visibleRange } from "../src/notes/virtual";

describe("visibleRange", () => {
  const base = { rowHeight: 50, viewportHeight: 200, overscan: 2 };

  it("renders the rows in view plus the overscan, clamped to the list", () => {
    expect(visibleRange({ ...base, count: 100, scrollTop: 0 })).toEqual([0, 1, 2, 3, 4, 5]);
    expect(visibleRange({ ...base, count: 100, scrollTop: 1000 })).toEqual([
      18, 19, 20, 21, 22, 23, 24, 25,
    ]);
    expect(visibleRange({ ...base, count: 3, scrollTop: 0 })).toEqual([0, 1, 2]);
    expect(visibleRange({ ...base, count: 0, scrollTop: 0 })).toEqual([]);
  });

  it("clamps a scroll offset beyond the end (the list shrank)", () => {
    expect(visibleRange({ ...base, count: 10, scrollTop: 99_999 })).toEqual([4, 5, 6, 7, 8, 9]);
  });

  it("keeps extra rows (the focused one) in order, ignoring out-of-range ones", () => {
    expect(visibleRange({ ...base, count: 100, scrollTop: 0, keep: [40, 2, -1, 100] })).toEqual([
      0, 1, 2, 3, 4, 5, 40,
    ]);
    expect(visibleRange({ ...base, count: 100, scrollTop: 1000, keep: [3] })).toEqual([
      3, 18, 19, 20, 21, 22, 23, 24, 25,
    ]);
  });

  it("stays small for a 10k list", () => {
    const rows = visibleRange({ ...base, count: 10_000, scrollTop: 250_000 });
    expect(rows.length).toBeLessThanOrEqual(200 / 50 + 2 * 2 + 1);
    expect(rows[0]).toBe(4998);
  });
});

describe("revealOffset", () => {
  it("scrolls the least needed to show a row, or not at all", () => {
    expect(revealOffset(5, 50, 0, 200)).toBe(100); // below: align its bottom
    expect(revealOffset(1, 50, 200, 200)).toBe(50); // above: align its top
    expect(revealOffset(2, 50, 50, 200)).toBeNull(); // already in view
  });
});

describe("navigateIndex", () => {
  it("moves by one, by a page and to both ends, clamped", () => {
    expect(navigateIndex("ArrowDown", 3, 10, 4)).toBe(4);
    expect(navigateIndex("ArrowUp", 0, 10, 4)).toBe(0);
    expect(navigateIndex("PageDown", 8, 10, 4)).toBe(9);
    expect(navigateIndex("PageUp", 5, 10, 4)).toBe(1);
    expect(navigateIndex("Home", 5, 10, 4)).toBe(0);
    expect(navigateIndex("End", 5, 10, 4)).toBe(9);
  });

  it("ignores other keys and empty lists", () => {
    expect(navigateIndex("Enter", 1, 10, 4)).toBeNull();
    expect(navigateIndex("ArrowDown", 0, 0, 4)).toBeNull();
  });
});
