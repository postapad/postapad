// The editor's Markdown parser strikes a label through exactly when the note format reads it as resolved (GFM
// flanking with the format's punctuation table, FORMAT.md §6.2), so Formatted and rich text mode never draw an open
// label as struck or a resolved one as plain.
import { describe, expect, it } from "vitest";
import { findLabelMatches } from "@postapad/core";
import { markdownParser } from "../src/editor/markdown";

const NAMES = ["a", "긴급"];

/** Per label in the text: whether a Strikethrough node of the editor covers it. */
function editorStruck(text: string): boolean[] {
  const spans: [number, number][] = [];
  markdownParser.parse(text).iterate({
    enter: (n) => {
      if (n.name === "Strikethrough") spans.push([n.from, n.to]);
    },
  });
  return findLabelMatches(text, NAMES).map((m) => spans.some(([f, t]) => f < m.from && m.to < t));
}

const coreResolved = (text: string): boolean[] =>
  findLabelMatches(text, NAMES).map((m) => m.resolved);

const CASES: [string, boolean][] = [
  ["~~[a]~~", true],
  ["~~[a]~~ x", true],
  ["~~[a]~~.", true],
  ["(~~[a]~~)", true],
  ["「~~[긴급]~~」", true],
  ["—~~[a]~~—", true],
  ["~~[긴급]~~한", false],
  ["가~~[긴급]~~", false],
  ["x~~[a]~~", false],
  ["~~[a]~~x", false],
  // Symbols are not punctuation in the format (as in cmark-gfm): a symbol next to the runs leaves the label open.
  ["~~[긴급]~~→", false],
  ["~~[a]~~✓", false],
  ["₩~~[a]~~", false],
  ["+~~[a]~~", true], // ASCII symbols are ASCII punctuation
  ["~~[a]~~\u{1F600}", false], // an emoji outside the BMP: a symbol
  ["\u{10100}~~[a]~~", true], // punctuation outside the BMP (Aegean word separator)
  ["x ~~~[a]~~", false], // a run of three is no delimiter (at a line start it would open a code fence)
  ["~~[a]~~~", false],
  ["\\~~~[a]~~", true], // an escaped tilde does not lengthen the run
];

describe("editor strikethrough follows the format's flanking rule", () => {
  for (const [text, resolved] of CASES) {
    it(JSON.stringify(text), () => {
      expect(coreResolved(text)).toEqual([resolved]);
      expect(editorStruck(text)).toEqual([resolved]);
    });
  }
});
