import { describe, expect, it } from "vitest";
import {
  frameOptions,
  noteWindowBounds,
  parseWindowFeatures,
  symbolColorFor,
  validateBarColor,
} from "./window-features";

const screenA = { x: 0, y: 0, width: 1920, height: 1040 };

describe("parseWindowFeatures", () => {
  it("reads the numeric place and size and ignores the rest", () => {
    expect(parseWindowFeatures("popup=yes,left=10,top=-20,width=520,height=680")).toEqual({
      x: 10,
      y: -20,
      width: 520,
      height: 680,
    });
    expect(parseWindowFeatures("width=abc,height=,left=1e3")).toEqual({});
    expect(parseWindowFeatures("")).toEqual({});
  });
});

describe("noteWindowBounds for a pane window", () => {
  it("allows a narrow window but still raises it to the pane minimum", () => {
    const min = { width: 240, height: 240 };
    expect(noteWindowBounds("width=320,height=600", null, [screenA], min)).toEqual({
      width: 320,
      height: 600,
    });
    expect(noteWindowBounds("width=100,height=100", null, [screenA], min)).toEqual({
      width: 240,
      height: 240,
    });
    // A note window keeps its larger minimum.
    expect(noteWindowBounds("width=320,height=240", null, [screenA]).width).toBe(480);
  });
});

describe("noteWindowBounds", () => {
  it("keeps the requested place when it is on a screen", () => {
    expect(noteWindowBounds("left=100,top=80,width=520,height=680", null, [screenA])).toEqual({
      x: 100,
      y: 80,
      width: 520,
      height: 680,
    });
  });
  it("drops a place that is off every screen (the system places the window)", () => {
    expect(noteWindowBounds("left=9000,top=80,width=520,height=680", null, [screenA])).toEqual({
      width: 520,
      height: 680,
    });
  });
  it("raises a tiny size to the minimum and caps a huge one", () => {
    const b = noteWindowBounds("width=10,height=99999", null, [screenA]);
    expect(b.width).toBe(480);
    expect(b.height).toBe(4096);
  });
  it("falls back to the saved size when the request has none", () => {
    expect(noteWindowBounds("popup=yes", { width: 900, height: 700 }, [screenA])).toEqual({
      width: 900,
      height: 700,
    });
  });
});

describe("title-bar overlay", () => {
  it("accepts only #rrggbb", () => {
    expect(validateBarColor("#F7F8FA")).toBe("#f7f8fa");
    for (const bad of ["red", "#fff", "#12345g", "rgb(0,0,0)", 5, null, "#f7f8fa;x"])
      expect(validateBarColor(bad)).toBeNull();
  });
  it("picks dark glyphs on a light bar and light glyphs on a dark bar", () => {
    expect(symbolColorFor("#ffffff")).toBe("#1b1d21");
    expect(symbolColorFor("#000000")).toBe("#f2f3f5");
    expect(symbolColorFor("#252a30")).toBe("#f2f3f5");
  });
  it("uses the overlay only on Windows", () => {
    expect(frameOptions("win32", false).titleBarStyle).toBe("hidden");
    expect(frameOptions("darwin", false)).toEqual({});
    expect(frameOptions("linux", true)).toEqual({});
  });
});
