import { describe, expect, it } from "vitest";
import {
  fitToArea,
  gatherLayout,
  noteIdOfLock,
  noteLockName,
  noteWindowName,
  noteWindowUrl,
  parseNoteWindowSearch,
  parseSavedWindow,
  parseWindowsMessage,
  serializeSavedWindow,
  windowKey,
} from "../src/windows/route";

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

describe("note window address", () => {
  it("round-trips through the parser", () => {
    const url = noteWindowUrl("https://postapad.test/", {
      noteId: ID.toLowerCase(),
      handOver: true,
    });
    const t = parseNoteWindowSearch(new URL(url).search);
    expect(t).toEqual({ noteId: ID, handOver: true, pip: false });
  });
  it("rejects other views and bad ids", () => {
    expect(parseNoteWindowSearch("?view=attachment&note=" + ID)).toBeNull();
    expect(parseNoteWindowSearch("?view=note&note=nope")).toBeNull();
    expect(parseNoteWindowSearch("")).toBeNull();
  });
  it("uses prefixed names for every origin-wide store", () => {
    expect(noteLockName(ID)).toBe(`postapad:note-${ID}`);
    expect(windowKey(ID)).toBe(`postapad:window:${ID}`);
    expect(noteWindowName(ID)).toBe(`postapad-note-${ID}`);
    expect(noteIdOfLock(noteLockName(ID))).toBe(ID);
    expect(noteIdOfLock("postapad:vault")).toBeNull();
  });
});

describe("remembered windows", () => {
  it("parses what it serializes and rejects garbage", () => {
    const raw = serializeSavedWindow({ x: 10.4, y: 20, w: 500, h: 400 });
    expect(parseSavedWindow(ID, raw)).toEqual({ noteId: ID, x: 10, y: 20, w: 500, h: 400 });
    expect(parseSavedWindow(ID, "{")).toBeNull();
    expect(parseSavedWindow(ID, '{"x":1}')).toBeNull();
    expect(parseSavedWindow("bad", raw)).toBeNull();
    expect(parseSavedWindow(ID, null)).toBeNull();
  });
  it("keeps a window inside the visible area", () => {
    const area = { x: 0, y: 0, w: 1000, h: 800 };
    expect(fitToArea({ x: 2500, y: -40, w: 500, h: 400 }, area)).toEqual({
      x: 500,
      y: 0,
      w: 500,
      h: 400,
    });
    expect(fitToArea({ x: 0, y: 0, w: 5000, h: 5000 }, area)).toEqual({
      x: 0,
      y: 0,
      w: 1000,
      h: 800,
    });
  });
});

describe("gather layout", () => {
  const area = { x: 0, y: 0, w: 1920, h: 1080 };
  it("puts windows right of the main window when there is room, in a column", () => {
    const out = gatherLayout({ x: 0, y: 0, w: 1000, h: 700 }, area, [
      { w: 500, h: 500 },
      { w: 500, h: 500 },
      { w: 500, h: 500 },
    ]);
    expect(out[0]).toEqual({ x: 1000, y: 0, w: 500, h: 500 });
    expect(out[1]).toEqual({ x: 1000, y: 500, w: 500, h: 500 });
    expect(out[2]).toEqual({ x: 1420, y: 0, w: 500, h: 500 }); // a new column, kept on the screen
  });
  it("uses the left side, then falls back to a cascade over the main window", () => {
    const left = gatherLayout({ x: 900, y: 0, w: 1020, h: 700 }, area, [{ w: 500, h: 500 }]);
    expect(left[0]!.x).toBeLessThan(900);
    const over = gatherLayout({ x: 0, y: 0, w: 1920, h: 1000 }, area, [
      { w: 500, h: 500 },
      { w: 500, h: 500 },
    ]);
    expect(over[1]!.x).toBeGreaterThan(over[0]!.x);
    over.forEach((b) => expect(b.x + b.w).toBeLessThanOrEqual(1920));
  });
});

describe("windows messages", () => {
  it("accepts ours and drops the rest", () => {
    expect(parseWindowsMessage({ type: "open", noteId: ID, from: "a" })).toEqual({
      type: "open",
      noteId: ID,
      from: "a",
    });
    expect(parseWindowsMessage({ type: "focus", noteId: "x" })).toBeNull();
    expect(
      parseWindowsMessage({ type: "gather", slots: { [ID]: { x: 1, y: 2, w: 3, h: 4 } } }),
    ).not.toBeNull();
    expect(parseWindowsMessage({ type: "gather", slots: { [ID]: { x: 1 } } })).toBeNull();
    expect(parseWindowsMessage("hi")).toBeNull();
  });
});

describe("raise message", () => {
  it("is parsed without a payload", async () => {
    const { parseWindowsMessage } = await import("../src/windows/route");
    expect(parseWindowsMessage({ type: "raise" })).toEqual({ type: "raise" });
  });
});
