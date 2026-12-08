// Table delimiter rows are recognized by a hand-written scanner. It must agree with the regular
// expression it replaced (apart from four or more columns of indentation, which make a line
// indented code) and stay linear. Which lines a table spans follows GFM.

import { describe, expect, it } from "vitest";
import { isTableDelimiter, scanBody, tableCellCount } from "./scan";

const DELIMITER =
  /^(?! {4})(?! {0,3}\t) {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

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

  it("a tab before the delimiter row reaches column four: not a delimiter row", () => {
    expect(isTableDelimiter("\t| --- |")).toBe(false);
    expect(isTableDelimiter("\t--- | ---")).toBe(false);
    expect(isTableDelimiter("  \t---|---")).toBe(false);
    expect(isTableDelimiter("| --- |\t")).toBe(true);
    expect(kinds("| [a] | b |\n\t| --- | --- |\n")).toEqual(["text", "text"]);
  });

  it("stays linear on long runs of spaces", () => {
    const t = performance.now();
    scanBody(`a|b\n|---${" ".repeat(300_000)}x\n`);
    scanBody(`a|b\n|${"- ".repeat(300_000)}x\n`);
    expect(performance.now() - t).toBeLessThan(3000);
  });
});

const kinds = (body: string) => scanBody(body).map((l) => l.kind);

describe("table extent (GFM)", () => {
  const T = "| a | b |\n| - | - |\n";

  it("counts cells like GFM: outer pipes add none, escaped pipes do not split", () => {
    expect(tableCellCount("| a | b |")).toBe(2);
    expect(tableCellCount("a | b")).toBe(2);
    expect(tableCellCount("| a | |")).toBe(2);
    expect(tableCellCount("| a \\| b |")).toBe(1);
    expect(tableCellCount("|")).toBe(0);
  });

  it("the header and the delimiter row need the same number of cells", () => {
    expect(kinds("| a | b | c |\n| - | - |\n")).toEqual(["text", "text"]);
    expect(kinds("| a |\n| - | - |\n")).toEqual(["text", "text"]);
    expect(kinds("| a |\n| :- |\n")).toEqual(["table", "table"]);
  });

  it("a setext underline wins over a one-column delimiter row", () => {
    expect(kinds("| a |\n---\n")[0]).not.toBe("table");
  });

  it("a line without pipes right after a table is a row; a blank line ends the table", () => {
    expect(kinds(T + "text\n\nafter\n")).toEqual(["table", "table", "table", "blank", "text"]);
  });

  it("another block ends the table: list item, quote, heading, indented code, HTML, rule", () => {
    expect(kinds(T + "- item\nmore\n")).toEqual(["table", "table", "text", "text"]);
    expect(kinds(T + "2. item\n")).toEqual(["table", "table", "text"]);
    expect(kinds(T + "-\n")).toEqual(["table", "table", "text"]);
    expect(kinds(T + "> q\n")).toEqual(["table", "table", "text"]);
    expect(kinds(T + "# h\nx\n")).toEqual(["table", "table", "heading", "text"]);
    expect(kinds(T + "    code\n")).toEqual(["table", "table", "indented-code"]);
    expect(kinds(T + "<span>\n")).toEqual(["table", "table", "html"]);
    expect(kinds(T + "***\nx\n")).toEqual(["table", "table", "thematic-break", "text"]);
    expect(kinds(T + "===\n")).toEqual(["table", "table", "table"]);
  });

  it("a table in a block quote ends where the quote depth changes", () => {
    const q = "> | a | b |\n> | - | - |\n";
    expect(kinds(q + "> row\n")).toEqual(["table", "table", "table"]);
    expect(kinds(q + "row\n")).toEqual(["table", "table", "text"]);
    expect(kinds(q + "> > deeper\n")).toEqual(["table", "table", "text"]);
    expect(kinds("> | a | b |\n| - | - |\n")).toEqual(["text", "text"]);
  });
});
