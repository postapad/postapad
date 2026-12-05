// The derived title strips inline markup by hand-written scanners (no backtracking regexes).
// They must give the same text as the regular expressions they replaced, and stay linear.

import { describe, expect, it } from "vitest";
import { deriveTitle, stripClosingHashes, stripInlineMarkup } from "./title";

/** The regular expression chain `stripInlineMarkup` used before the scanners (no note links). */
function referenceStrip(input: string): string {
  const esc: string[] = [];
  let s = input.replace(/\\([!-/:-@[-`{-~])/g, (_m, c: string) => {
    esc.push(c);
    return `${esc.length - 1}`;
  });
  s = s.replace(/<(https?:\/\/[^<>\s]+|[^<>\s@]+@[^<>\s]+)>/g, "$1");
  s = s.replace(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, "");
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  s = s.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, "$2");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  s = s.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2");
  s = s.replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, "$1$2");
  s = s.replace(/(^|[^\w_])_(?=\S)([^_]*?\S)_(?![\w_])/g, "$1$2");
  s = s.replace(/(\d+)/g, (_m, n: string) => esc[Number(n)]!);
  return s.replace(/\s+/g, " ").trim();
}

const PIECES = [
  "`",
  "``",
  "```",
  "*",
  "**",
  "***",
  "_",
  "__",
  "~~",
  "~",
  "[",
  "]",
  "(",
  ")",
  "!",
  "![",
  "](",
  "][",
  "\\",
  "<",
  ">",
  "a",
  "b",
  " ",
  "\n",
  "\t",
  "1",
  "é",
  "😀",
  " ",
  "http://x",
];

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

describe("stripInlineMarkup", () => {
  it("matches the regular expression chain on random inline text", () => {
    const rand = rng(61);
    let checked = 0;
    for (let n = 0; n < 150_000; n++) {
      const len = 1 + Math.floor(rand() * 14);
      let s = "";
      for (let k = 0; k < len; k++) s += PIECES[Math.floor(rand() * PIECES.length)]!;
      if (s.includes("[[")) continue;
      checked++;
      expect(stripInlineMarkup(s), JSON.stringify(s)).toBe(referenceStrip(s));
    }
    expect(checked).toBeGreaterThan(100_000);
  });

  it("matches on dense markers", () => {
    const rand = rng(62);
    const dense = ["`", "``", "*", "**", "_", "__", "a", " ", "[", "]", "(", ")", "!", "~~"];
    for (let n = 0; n < 150_000; n++) {
      const len = 1 + Math.floor(rand() * 22);
      let s = "";
      for (let k = 0; k < len; k++) s += dense[Math.floor(rand() * dense.length)]!;
      if (s.includes("[[")) continue;
      expect(stripInlineMarkup(s), JSON.stringify(s)).toBe(referenceStrip(s));
    }
  });
});

describe("stripClosingHashes", () => {
  it("matches the regular expressions on random heading text", () => {
    const rand = rng(63);
    const pieces = [" ", "\t", "#", "##", "a", "\\", "\r", " "];
    for (let n = 0; n < 100_000; n++) {
      const len = Math.floor(rand() * 12);
      let s = "";
      for (let k = 0; k < len; k++) s += pieces[Math.floor(rand() * pieces.length)]!;
      const want = s.replace(/[ \t]+#+[ \t]*$/, "").replace(/^#+[ \t]*$/, "");
      expect(stripClosingHashes(s), JSON.stringify(s)).toBe(want);
    }
  });
});

describe("derived title stays linear", () => {
  // Generous for slow CI machines; a quadratic scan of these inputs takes far longer.
  const BUDGET_MS = 3000;
  const CASES: Record<string, string> = {
    "backtick run": "`".repeat(50_000),
    "growing backtick runs": Array.from({ length: 1000 }, (_, i) => "`".repeat(i + 1)).join(" "),
    "unclosed code spans": "` a ``` b ".repeat(20_000),
    "open brackets": "[".repeat(100_000),
    "open image brackets": "![".repeat(50_000),
    "unclosed links": "[a](b ".repeat(30_000),
    "unclosed reference links": "[a][b ".repeat(30_000),
    "closing brackets only": "[a]".repeat(50_000),
    "unclosed bold": "**a ".repeat(50_000),
    "unclosed underscore bold": "__a ".repeat(50_000),
    "unclosed italics": "*a ".repeat(50_000),
    "unclosed underscore italics": "_a ".repeat(50_000),
    "star runs": "*".repeat(100_000),
    "star and text": "a *b".repeat(50_000),
    tildes: "~~a ".repeat(50_000),
    "note links": "[[a".repeat(30_000),
    "angle brackets": "<a ".repeat(50_000),
    escapes: "\\*".repeat(50_000),
    "heading with trailing spaces": `# a${" ".repeat(100_000)}b`,
    "heading with trailing tabs and a hash": `# a${"\t".repeat(100_000)}#b`,
  };
  for (const [name, body] of Object.entries(CASES)) {
    it(name, () => {
      const t = performance.now();
      deriveTitle(body);
      expect(performance.now() - t).toBeLessThan(BUDGET_MS);
    });
  }
});
