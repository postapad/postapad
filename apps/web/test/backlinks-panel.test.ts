import { describe, expect, it } from "vitest";
import { CONTEXT_MAX, contextLine, readableSnippet } from "../src/panels/backlinks/context";
import {
  isBacklinksVisible,
  setBacklinksVisible,
  subscribeBacklinksPanel,
  toggleBacklinks,
} from "../src/panels/backlinks/store";

describe("contextLine", () => {
  it("returns the line the link sits on", () => {
    const text = "# Title\nsee [[A|alpha]] now\nlast";
    const from = text.indexOf("[[");
    expect(contextLine(text, from, from + 9)).toBe("see [[A|alpha]] now");
  });
  it("handles CRLF, first and last lines, and collapses white space", () => {
    expect(contextLine("a\r\n  b \t [[x]]  c\r\nd", 8)).toBe("b [[x]] c");
    expect(contextLine("[[x]] first", 0)).toBe("[[x]] first");
    expect(contextLine("one\n[[x]]", 4)).toBe("[[x]]");
  });
  it("is empty for an offset outside the text", () => {
    expect(contextLine("abc", 9)).toBe("");
    expect(contextLine("abc", -1)).toBe("");
  });
  it("cuts a long line around the link with ellipses", () => {
    const line = "a".repeat(500) + "[[x]]" + "b".repeat(500);
    const out = contextLine(line, 500, 505);
    expect(out.length).toBeLessThanOrEqual(CONTEXT_MAX + 2);
    expect(out).toContain("[[x]]");
    expect(out.startsWith("\u2026")).toBe(true);
    expect(out.endsWith("\u2026")).toBe(true);
  });
  it("never splits a surrogate pair at a cut", () => {
    const line = "\u{1F600}".repeat(300) + "[[x]]" + "\u{1F600}".repeat(300);
    const out = contextLine(line, 600, 605).replace(/\u2026/g, "");
    expect(out).not.toMatch(/(^[\udc00-\udfff])|([\ud800-\udbff]$)/);
  });
  it("keeps markup characters as plain text", () => {
    expect(contextLine("<img src=x onerror=1> [[x]]", 21)).toBe("<img src=x onerror=1> [[x]]");
  });
});

describe("panel visibility store", () => {
  it("toggles and notifies once per change", () => {
    setBacklinksVisible(false);
    let n = 0;
    const off = subscribeBacklinksPanel(() => n++);
    toggleBacklinks();
    setBacklinksVisible(true);
    expect(isBacklinksVisible()).toBe(true);
    toggleBacklinks();
    off();
    expect(isBacklinksVisible()).toBe(false);
    expect(n).toBe(2);
  });
});

describe("readableSnippet", () => {
  it("shows titles and drops emphasis markers", () => {
    expect(
      readableSnippet("see [[01ABC|Meeting notes]] on **2026-12-21** and *soon* ~~old~~"),
    ).toBe("see Meeting notes on 2026-12-21 and soon old");
  });
  it("cleans a link cut by the ellipsis", () => {
    expect(readableSnippet("See [[01ABC|Reading …")).toBe("See Reading …");
  });
  it("keeps lone asterisks and snake_case", () => {
    expect(readableSnippet("2 * 3 and my_var_name")).toBe("2 * 3 and my_var_name");
  });
});
