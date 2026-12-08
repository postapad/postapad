import { describe, expect, it } from "vitest";
import {
  DEFAULT_LAYOUT,
  canReorderPane,
  isPaneInWindow,
  movePane,
  normalizeLayout,
  paneSlot,
  reorderPane,
  withPaneHeight,
  withPaneWindow,
} from "./layout";

describe("normalizeLayout", () => {
  it("gives today's shell for nothing or garbage", () => {
    expect(normalizeLayout(undefined)).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout("x")).toEqual(DEFAULT_LAYOUT);
    expect(normalizeLayout({ slots: 3, windows: "groups" })).toEqual(DEFAULT_LAYOUT);
  });
  it("keeps every pane once and puts a missing one back home", () => {
    const l = normalizeLayout({
      slots: { left: ["groups", "groups", "notes"], right: ["groups", "outline"], bottom: [] },
    });
    expect(l.slots.left).toEqual(["groups", "notes"]);
    expect(l.slots.right).toEqual(["outline", "properties", "backlinks"]);
  });
  it("keeps ids of a newer build and drops nothing else", () => {
    const l = normalizeLayout({ slots: { left: ["tasks"] }, windows: ["tasks", "groups"] });
    expect(l.unknown).toEqual(["tasks"]);
    expect(l.windows).toEqual(["groups"]);
    expect(normalizeLayout(l).unknown).toEqual(["tasks"]);
  });
  it("lets only a windowable pane have a window", () => {
    expect(normalizeLayout({ windows: ["notes", "groups", "groups"] }).windows).toEqual(["groups"]);
  });
});

describe("withPaneWindow", () => {
  it("opens and closes a pane's window, and ignores a pane that cannot have one", () => {
    const open = withPaneWindow(DEFAULT_LAYOUT, "groups", true);
    expect(isPaneInWindow(open, "groups")).toBe(true);
    expect(withPaneWindow(open, "groups", false)).toEqual(DEFAULT_LAYOUT);
    expect(withPaneWindow(DEFAULT_LAYOUT, "notes", true)).toBe(DEFAULT_LAYOUT);
    expect(withPaneWindow(open, "groups", true)).toBe(open);
  });
});

describe("movePane and sizes", () => {
  it("moves a pane to the end of another slot and out of its window", () => {
    const inWindow = withPaneWindow(DEFAULT_LAYOUT, "groups", true);
    const moved = movePane(inWindow, "groups", "right");
    expect(paneSlot(moved, "groups")).toBe("right");
    expect(moved.slots.right).toEqual(["properties", "outline", "backlinks", "groups"]);
    expect(moved.slots.left).toEqual(["notes"]);
    expect(moved.windows).toEqual([]);
    expect(normalizeLayout(moved)).toEqual(moved);
  });
  it("leaves the note list and an unchanged place alone", () => {
    expect(movePane(DEFAULT_LAYOUT, "notes", "right")).toBe(DEFAULT_LAYOUT);
    expect(movePane(DEFAULT_LAYOUT, "outline", "right")).toBe(DEFAULT_LAYOUT);
  });
  it("keeps a dragged height within limits and forgets it when the pane moves", () => {
    const l = withPaneHeight(DEFAULT_LAYOUT, "outline", 5);
    expect(l.sizes.outline).toBe(80);
    expect(normalizeLayout({ sizes: { outline: 300, nope: 5, backlinks: "x" } }).sizes).toEqual({
      outline: 300,
    });
    expect(movePane(l, "outline", "bottom").sizes.outline).toBeUndefined();
    expect(withPaneHeight(l, "outline", null).sizes).toEqual({});
  });
});

describe("reorderPane", () => {
  it("swaps a pane with its neighbour in the slot and keeps every pane once", () => {
    const l = DEFAULT_LAYOUT;
    expect(canReorderPane(l, "properties", -1)).toBe(false);
    expect(canReorderPane(l, "properties", 1)).toBe(true);
    const down = reorderPane(l, "properties", 1);
    expect(down.slots.right).toEqual(["outline", "properties", "backlinks"]);
    expect(reorderPane(down, "properties", -1).slots.right).toEqual(l.slots.right);
    expect(reorderPane(l, "properties", -1)).toBe(l);
    expect(reorderPane(l, "backlinks", 1)).toBe(l);
  });
  it("skips the note list and the sidebar's group tree, and keeps sizes with their pane", () => {
    const l = withPaneHeight(DEFAULT_LAYOUT, "outline", 200);
    expect(canReorderPane(l, "groups", 1)).toBe(false);
    expect(reorderPane(l, "outline", 1).sizes).toEqual({ outline: 200 });
    const moved = movePane(l, "groups", "right");
    expect(reorderPane(moved, "groups", -1).slots.right).toEqual([
      "properties",
      "outline",
      "groups",
      "backlinks",
    ]);
  });
});
