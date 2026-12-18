import { describe, expect, it } from "vitest";
import {
  consoleRecord,
  createConsoleLimiter,
  errorClassOf,
  fromMainFrame,
} from "./console-forward";

describe("consoleRecord", () => {
  it("keeps warnings and errors only", () => {
    expect(consoleRecord("info", "x", "", 1)).toBeNull();
    expect(consoleRecord("debug", "x", "", 1)).toBeNull();
    expect(consoleRecord("warning", "w", "app://postapad/assets/a.js", 3)?.event).toBe(
      "renderer-warning",
    );
    expect(consoleRecord("error", "e", "app://postapad/assets/a.js", 3)?.event).toBe(
      "renderer-error",
    );
  });
  it("never keeps the message text, only the class, file and line", () => {
    const r = consoleRecord(
      "error",
      "Uncaught TypeError: cannot read my diary entry about Anna",
      "app://postapad/assets/a.js?v=1",
      9,
    );
    expect(r?.fields).toEqual({ class: "TypeError", source: "a.js", line: 9 });
    expect(JSON.stringify(r)).not.toContain("diary");
    expect(errorClassOf("plain words from a plugin")).toBe("console");
  });
});

describe("fromMainFrame", () => {
  it("is true for a top frame only, and false for a missing one", () => {
    expect(fromMainFrame({ parent: null })).toBe(true);
    expect(fromMainFrame({ parent: {} })).toBe(false);
    expect(fromMainFrame(null)).toBe(false);
    expect(fromMainFrame(undefined)).toBe(false);
  });
});

describe("console limiter", () => {
  it("lets the first messages of a window through, then one in a while", () => {
    const l = createConsoleLimiter(3, 5);
    const got = Array.from({ length: 12 }, () => l.allow(1));
    expect(got.filter(Boolean).length).toBe(3 + 2); // 1-3, then 5? n=5,10
    expect(l.allow(2)).toBe(true); // another window has its own count
  });
});
