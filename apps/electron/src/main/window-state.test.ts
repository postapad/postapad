import { describe, expect, it } from "vitest";
import { sanitizeSize, sanitizeWindowState } from "./window-state";

const screen = [{ x: 0, y: 0, width: 1920, height: 1040 }];

describe("sanitizeWindowState", () => {
  it("keeps a valid on-screen rectangle", () => {
    expect(
      sanitizeWindowState({ x: 10, y: 20, width: 800, height: 600, maximized: true }, screen),
    ).toEqual({
      x: 10,
      y: 20,
      width: 800,
      height: 600,
      maximized: true,
    });
  });
  it("ignores off-screen, tiny, absurd and malformed values", () => {
    for (const raw of [
      { x: 5000, y: 0, width: 800, height: 600 },
      { x: -790, y: 0, width: 800, height: 600 },
      { x: 0, y: 0, width: 100, height: 100 },
      { x: 0, y: 0, width: 99999, height: 600 },
      { x: 0.5, y: 0, width: 800, height: 600 },
      { x: "0", y: 0, width: 800, height: 600 },
      null,
      "corrupt",
      [],
    ]) {
      expect(sanitizeWindowState(raw, screen), JSON.stringify(raw)).toBeNull();
    }
  });
  it("accepts a window that overlaps a secondary display by 100x100", () => {
    const two = [...screen, { x: 1920, y: 0, width: 1920, height: 1040 }];
    expect(sanitizeWindowState({ x: 2000, y: 100, width: 800, height: 600 }, two)).not.toBeNull();
  });
  it("note windows keep a size only", () => {
    expect(sanitizeSize({ width: 700, height: 500, x: 3 })).toEqual({ width: 700, height: 500 });
    expect(sanitizeSize({ width: 10, height: 500 })).toBeNull();
  });
});
