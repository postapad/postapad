// The Unicode punctuation table of the flanking rules exists twice, in TypeScript and in Rust
// (one rule for both cores). The two must list the same ranges.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PUNCTUATION_RANGES, isPunctuation } from "../src/content/punctuation";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

describe("punctuation table", () => {
  it("TypeScript and Rust list the same ranges", () => {
    const rs = readFileSync(join(ROOT, "crates/postapad-core/src/content/punctuation.rs"), "utf8");
    const body = rs.slice(rs.indexOf("const RANGES"), rs.indexOf("];"));
    const rust = [...body.matchAll(/\((0x[0-9A-F]+), (0x[0-9A-F]+)\)/g)].flatMap((m) => [
      Number(m[1]),
      Number(m[2]),
    ]);
    expect(rust.length).toBeGreaterThan(300);
    expect(rust).toEqual([...PUNCTUATION_RANGES]);
  });

  it("ranges are sorted and disjoint; ASCII punctuation counts", () => {
    for (let k = 0; k + 1 < PUNCTUATION_RANGES.length; k += 2) {
      expect(PUNCTUATION_RANGES[k]!).toBeLessThanOrEqual(PUNCTUATION_RANGES[k + 1]!);
      if (k + 2 < PUNCTUATION_RANGES.length)
        expect(PUNCTUATION_RANGES[k + 1]!).toBeLessThan(PUNCTUATION_RANGES[k + 2]!);
    }
    for (const c of "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~「」。¡")
      expect(isPunctuation(c.codePointAt(0)!)).toBe(true);
    for (const c of "a0 한€ ") expect(isPunctuation(c.codePointAt(0)!)).toBe(false);
  });
});
