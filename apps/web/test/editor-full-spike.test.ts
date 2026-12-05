// Full-WYSIWYG prototype on CodeMirror: the view never changes the stored text (every corpus case, LF and CRLF),
// and the editing rules that make hidden Markdown behave like rich text produce minimal, predictable changes.
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { WYSIWYG_CORPUS } from "../src/editor/spike/corpus";
import {
  atomicRanges,
  backspaceBlockPrefix,
  computeFullPreview,
  emptyMarkAround,
  insertionPoint,
} from "../src/editor/spike/full-model";
import { cellChange, parseTable } from "../src/editor/spike/table";
import { lineSeparatorFor } from "../src/editor/doc-text";

const hidden = (text: string, specs: ReturnType<typeof computeFullPreview>) =>
  specs.flatMap((s) => (s.type === "hide" ? [text.slice(s.from, s.to)] : []));
const apply = (text: string, c: { from: number; to: number; insert: string }) =>
  text.slice(0, c.from) + c.insert + text.slice(c.to);

describe("full mode keeps the stored text byte-exact", () => {
  for (const c of WYSIWYG_CORPUS) {
    it(c.name, () => {
      const state = EditorState.create({ doc: c.text, extensions: [lineSeparatorFor(c.text)] });
      const specs = computeFullPreview(state.doc.toString());
      // The view is computed from the text and never produces a change; the stored text comes back exactly.
      expect(state.sliceDoc()).toBe(c.text);
      for (const s of specs) {
        if (s.type === "line") expect(s.at).toBeLessThanOrEqual(state.doc.length);
        else if (s.type === "table") expect(s.model.to).toBeLessThanOrEqual(state.doc.length);
        else expect(s.to).toBeLessThanOrEqual(state.doc.length);
      }
    });
  }
});

describe("computeFullPreview", () => {
  it("hides every marker regardless of the caret", () => {
    const text = "## 제목\n**굵게** [docs](https://e.com) \\* <https://x.y>";
    expect(hidden(text, computeFullPreview(text))).toEqual([
      "## ",
      "**",
      "**",
      "[",
      "](https://e.com)",
      "\\",
      "<",
      ">",
    ]);
  });
  it("hides a setext underline and keeps a thematic break as a rule", () => {
    const text = "Title\n---\n\nabove\n\n---\n\nbelow\n";
    const specs = computeFullPreview(text);
    expect(hidden(text, specs)).toEqual(["---", "---"]);
    expect(specs.some((s) => s.type === "line" && s.cls === "cm-md-hr")).toBe(true);
  });
  it("draws a table as one widget and no inline specs inside it", () => {
    const text = "a\n\n| **x** | y |\n| --- | --- |\n| 1 | 2 |\n";
    const specs = computeFullPreview(text);
    const tables = specs.filter((s) => s.type === "table");
    expect(tables).toHaveLength(1);
    expect(hidden(text, specs)).toEqual([]);
  });
  it("makes hidden markers and widgets atomic, merged", () => {
    const text = "- [ ] **a**";
    const r = atomicRanges(computeFullPreview(text));
    expect(r.map((x) => text.slice(x.from, x.to))).toEqual(["- [ ] **", "**"]);
  });
});

describe("table model", () => {
  it("finds cell ranges with and without outer pipes, unescaping \\|", () => {
    const text = "| expr | note |\n| :-- | --: |\n| `a \\| b` | pipe |\n";
    const t = parseTable(text, 0, text.length - 1);
    expect(t.rows.map((r) => r.map((c) => c.text))).toEqual([
      ["expr", "note"],
      ["`a | b`", "pipe"],
    ]);
    expect(t.align).toEqual(["left", "right"]);
    const bare = "a | b\n--|--\n1 | 2";
    expect(parseTable(bare, 0, bare.length).rows.map((r) => r.map((c) => c.text))).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });
  it("a cell edit replaces only that cell's source (padding and CRLF kept)", () => {
    const text = "| name  | qty |\r\n|:------|----:|\r\n| apple |   3 |\r\n";
    const t = parseTable(text, 0, text.length - 2);
    const cell = t.rows[1]![1]!;
    expect(apply(text, cellChange(cell, "4|5"))).toBe(
      "| name  | qty |\r\n|:------|----:|\r\n| apple |   4\\|5 |\r\n",
    );
  });
});

describe("editing rules", () => {
  it("typing at the end of bold continues the bold; code spans and links do not", () => {
    expect(insertionPoint("**bold** x", 8, false)).toBe(6);
    expect(insertionPoint("**bold** x", 8, true)).toBe(8);
    expect(insertionPoint("~~del~~", 7, false)).toBe(5);
    expect(insertionPoint("`code`", 6, false)).toBe(6);
    expect(insertionPoint("**한글**", 6, false)).toBe(4);
  });
  it("Backspace at the start of a block removes only its hidden prefix", () => {
    // [line, length of its hidden prefix (caret goes right after it), line after Backspace]
    const cases: Array<[string, number, string]> = [
      ["## Title", 3, "Title"],
      ["> quote", 2, "quote"],
      ["> > inner", 4, "> inner"],
      ["  - item", 4, "  item"],
      ["1. step", 3, "step"],
      ["- [ ] todo", 6, "- todo"],
      ["> - [x] done", 8, "> - done"],
    ];
    for (const [line, prefix, want] of cases) {
      const text = `before\n${line}`;
      const change = backspaceBlockPrefix(text, 7 + prefix);
      expect(change, line).not.toBeNull();
      expect(apply(text, change!), line).toBe(`before\n${want}`);
    }
    expect(backspaceBlockPrefix("plain text", 3)).toBeNull();
  });
  it("deleting the last character of a mark removes the empty markers", () => {
    expect(emptyMarkAround("a **** b", 4)).toEqual({ from: 2, to: 6 });
    expect(emptyMarkAround("~~~~", 2)).toEqual({ from: 0, to: 4 });
    expect(emptyMarkAround("*****", 2)).toBeNull();
    expect(emptyMarkAround("**x**", 2)).toBeNull();
  });
});

describe("full-mode view cost", () => {
  it("builds the view of a 3000-line note quickly", () => {
    const block = WYSIWYG_CORPUS.filter((c) => c.area !== "crlf")
      .map((c) => c.text)
      .join("\n");
    let text = "";
    while (text.split("\n").length < 3000) text += block + "\n";
    const t0 = performance.now();
    const specs = computeFullPreview(text);
    const ms = performance.now() - t0;
    expect(specs.length).toBeGreaterThan(1000);
    expect(ms).toBeLessThan(2000); // generous for CI; measured locally in the spike report
  });
});
