import { describe, expect, it } from "vitest";
import { diffLines, foldDiff, lineEnding, linesWithEndings } from "./diff";

const render = (a: string, b: string, max?: number) =>
  diffLines(a, b, max).lines.map(
    (l) => (l.kind === "same" ? " " : l.kind === "add" ? "+" : "-") + l.text,
  );

describe("linesWithEndings", () => {
  it("keeps every line ending and joins back to the text", () => {
    for (const text of ["", "a", "a\n", "a\r\nb\rc\nd", "\n\n", "한글\r\n", "x\r"]) {
      expect(linesWithEndings(text).join("")).toBe(text);
    }
    expect(linesWithEndings("a\r\nb\rc\nd")).toEqual(["a\r\n", "b\r", "c\n", "d"]);
    expect(lineEnding("x\r\n")).toBe("\r\n");
    expect(lineEnding("x")).toBe("");
  });
});

describe("diffLines", () => {
  it("finds inserted, removed and kept lines", () => {
    expect(render("a\nb\nc\n", "a\nx\nc\nd\n")).toEqual([" a\n", "-b\n", "+x\n", " c\n", "+d\n"]);
    expect(diffLines("a\nb\n", "a\nb\n")).toMatchObject({ added: 0, removed: 0, coarse: false });
    expect(render("", "a\n")).toEqual(["+a\n"]);
    expect(render("a\n", "")).toEqual(["-a\n"]);
  });

  it("shows line-ending-only and final-newline changes", () => {
    expect(render("a\nb\n", "a\r\nb\n")).toEqual(["-a\n", "+a\r\n", " b\n"]);
    expect(render("a\nb", "a\nb\n")).toEqual([" a\n", "-b", "+b\n"]);
  });

  it("rebuilds both texts from the diff (random cases)", () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const words = ["a\n", "b\n", "c\r\n", "한\n", "x", "\n"];
    for (let round = 0; round < 300; round++) {
      const make = () => Array.from({ length: rnd(12) }, () => words[rnd(words.length)]!).join("");
      const a = make();
      const b = make();
      const d = diffLines(a, b);
      const before = d.lines
        .filter((l) => l.kind !== "add")
        .map((l) => l.text)
        .join("");
      const after = d.lines
        .filter((l) => l.kind !== "del")
        .map((l) => l.text)
        .join("");
      // Joined pieces may merge a line without ending into the next; compare as texts.
      expect(before).toBe(a);
      expect(after).toBe(b);
    }
  });

  it("falls back to one block when too many lines differ", () => {
    const a = Array.from({ length: 50 }, (_, i) => `a${i}\n`).join("");
    const b = Array.from({ length: 50 }, (_, i) => `b${i}\n`).join("");
    const d = diffLines("same\n" + a + "end\n", "same\n" + b + "end\n", 10);
    expect(d.coarse).toBe(true);
    expect(d.removed).toBe(50);
    expect(d.added).toBe(50);
    expect(d.lines[0]).toEqual({ kind: "same", text: "same\n" });
    expect(d.lines[d.lines.length - 1]).toEqual({ kind: "same", text: "end\n" });
  });

  it("handles a large text with a small change quickly", () => {
    const big = Array.from({ length: 60_000 }, (_, i) => `line ${i}\n`).join("");
    const changed = big.replace("line 30000\n", "line 30000 changed\n");
    const t0 = Date.now();
    const d = diffLines(big, changed);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect([d.added, d.removed, d.coarse]).toEqual([1, 1, false]);
  });
});

describe("foldDiff", () => {
  it("folds long unchanged runs and keeps context", () => {
    const a = Array.from({ length: 20 }, (_, i) => `${i}\n`).join("");
    const b = a.replace("10\n", "ten\n");
    const blocks = foldDiff(diffLines(a, b).lines, 2);
    expect(
      blocks.map((x) => (x.kind === "fold" ? `fold ${x.count}` : `lines ${x.lines.length}`)),
    ).toEqual(["fold 8", "lines 6", "fold 7"]);
  });
});
