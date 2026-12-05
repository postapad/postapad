// Table delimiter rows are recognized by a hand-written scanner. It must agree with the regular
// expression it replaced (apart from four or more spaces of indentation, which make a line
// indented code) and stay linear.

import { describe, expect, it } from "vitest";
import { isTableDelimiter, scanBody } from "./scan";

const DELIMITER = /^(?! {4}) {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

function rng(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
}

describe("isTableDelimiter", () => {
  it("matches the regular expression on random rows", () => {
    const rand = rng(71);
    const pieces = [" ", "  ", "\t", "|", "-", "--", ":", "a", "\u00a0"];
    for (let n = 0; n < 100_000; n++) {
      const len = Math.floor(rand() * 14);
      let s = "";
      for (let k = 0; k < len; k++) s += pieces[Math.floor(rand() * pieces.length)]!;
      expect(isTableDelimiter(s), JSON.stringify(s)).toBe(DELIMITER.test(s));
    }
  });

  it("four spaces of indentation are not a delimiter row", () => {
    expect(isTableDelimiter("   ---")).toBe(true);
    expect(isTableDelimiter("    ---")).toBe(false);
    expect(isTableDelimiter("    | --- |")).toBe(false);
    expect(scanBody("| [a] |\n    --- |\n").map((l) => l.kind)).toEqual(["text", "text"]);
    expect(scanBody("| [a] |\n   --- |\n").map((l) => l.kind)).toEqual(["table", "table"]);
  });

  it("stays linear on long runs of spaces", () => {
    const t = performance.now();
    scanBody(`a|b\n|---${" ".repeat(300_000)}x\n`);
    scanBody(`a|b\n|${"- ".repeat(300_000)}x\n`);
    expect(performance.now() - t).toBeLessThan(3000);
  });
});
