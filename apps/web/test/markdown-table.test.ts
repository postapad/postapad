// The editor's Markdown parser finds tables by the same rule as the note format's scan, so Formatted and rich text
// mode draw a table over exactly the lines GFM and the labels, checkboxes and title treat as one. The same cases
// are in packages/core/src/content/scan-table.test.ts.
import { describe, expect, it } from "vitest";
import { markdownParser } from "../src/editor/markdown";

/**
 * Per line: "T" when a Table node covers part of the line's text, else ".". Inside a block quote the table starts
 * after the `> ` marker, not at the line start.
 */
function editorTableLines(text: string): string {
  const lines = text.split("\n").slice(0, -1);
  const spans: [number, number][] = [];
  let p = 0;
  for (const l of lines) {
    spans.push([p, p + l.length]);
    p += l.length + 1;
  }
  const hit = new Set<number>();
  markdownParser.parse(text).iterate({
    enter: (n) => {
      if (n.name !== "Table") return;
      spans.forEach(([s, e], i) => {
        if (n.from < e && n.to > s) hit.add(i);
      });
      return false;
    },
  });
  return lines.map((_, i) => (hit.has(i) ? "T" : ".")).join("");
}

const T = "| a | b |\n| - | - |\n";
const CASES: [string, string][] = [
  [T + "| 1 | 2 |\ntext\n", "TTTT"],
  [T + "text\n\nafter\n", "TTT.."],
  [T + "- item\n", "TT."],
  [T + "2. item\n", "TT."],
  [T + "-\n", "TT."],
  [T + "---\n", "TT."],
  [T + "===\n", "TTT"],
  [T + "> q\n", "TT."],
  [T + "# h\nx\n", "TT.."],
  [T + "    code\n", "TT."],
  [T + "<span>\n", "TT."],
  [T + "```\nx\n```\n", "TT..."],
  ["| a | b |\n\t| - | - |\n", ".."],
  ["| a | b |\n  \t| - | - |\n", ".."],
  ["| a | b |\n    | - | - |\n", ".."],
  ["| a | b | c |\n| - | - |\n", ".."],
  ["| a |\n| - | - |\n", ".."],
  ["a | b\n--- | ---\n", "TT"],
  ["para\n| a | b |\n| - | - |\n", ".TT"],
  ["> | a | b |\n> | - | - |\n> row\n", "TTT"],
  ["> | a | b |\n> | - | - |\nlazy\n", "TT."],
  ["> | a | b |\n| - | - |\n", ".."],
];

describe("editor tables follow the format's table rule (GFM)", () => {
  for (const [text, want] of CASES) {
    it(JSON.stringify(text), () => {
      expect(editorTableLines(text)).toBe(want);
    });
  }
});
