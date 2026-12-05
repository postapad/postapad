// Byte-exact editing (text in === text out): line separators, CRLF / CR / mixed documents, Korean text.
// Runs the same path the editor uses: EditorState (no DOM) + pure command + editToChanges.
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import {
  detectLineSeparator,
  docText,
  editToChanges,
  lineSeparatorFor,
  normalizeInsert,
  viewText,
} from "../src/editor/doc-text";
import { applyFormat, continueList, type FormatKind, type Sel } from "../src/editor/formatting";
import { indentEdit } from "../src/editor/indent";

const stateOf = (text: string) =>
  EditorState.create({ doc: text, extensions: [lineSeparatorFor(text)] });

/** Apply a command the way CmEditor.applyEdit does and return the stored text. */
function command(text: string, sel: Sel, kind: FormatKind | "enter" | "tab"): string {
  const st = stateOf(text);
  const view = viewText(st);
  const edit =
    kind === "enter"
      ? continueList(view, sel)
      : kind === "tab"
        ? indentEdit(view, sel, 2, false)
        : applyFormat(view, sel, kind);
  if (!edit) return docText(st);
  return docText(st.update({ changes: st.changes(editToChanges(st, edit)) }).state);
}

/** Editor position of `needle` (line breaks count as one position). */
const pos = (text: string, needle: string): number => {
  const st = stateOf(text);
  const i = viewText(st).indexOf(needle);
  if (i < 0) throw new Error(`missing ${needle}`);
  return i;
};

describe("line separator", () => {
  it("is the first line ending, LF when none", () => {
    expect(detectLineSeparator("a\r\nb\nc")).toBe("\r\n");
    expect(detectLineSeparator("a\nb\r\n")).toBe("\n");
    expect(detectLineSeparator("a\rb")).toBe("\r");
    expect(detectLineSeparator("one line")).toBe("\n");
  });
});

describe("round trip without edits", () => {
  const samples = [
    "",
    "plain",
    "a\nb\n",
    "a\r\nb\r\n",
    "a\rb\r",
    "mixed\r\nline\nend\rings\r\n",
    "\r\n\r\n\n",
    "﻿# BOM 제목\r\n본문 ---\r\n---\r\n",
    "```\r\nunclosed fence\r\n",
    "NFD 한글: 한글\n",
    "tabs\tand  spaces  \n nbsp​zwsp",
  ];
  it.each(samples)("state text === input (%j)", (text) => {
    expect(docText(stateOf(text))).toBe(text);
  });
});

describe("commands keep untouched bytes", () => {
  it("bold in a CRLF document changes only the delimiters", () => {
    const text = "제목\r\n오늘 회의 메모\r\n끝\r\n";
    const p = pos(text, "회의");
    expect(command(text, { from: p, to: p + 2 }, "bold")).toBe(
      "제목\r\n오늘 **회의** 메모\r\n끝\r\n",
    );
  });
  it("bullet over several CRLF lines keeps every CRLF", () => {
    const text = "a\r\nb\r\nc\r\n";
    const st = stateOf(text);
    expect(command(text, { from: 0, to: st.doc.length - 1 }, "bullet")).toBe(
      "- a\r\n- b\r\n- c\r\n",
    );
  });
  it("mixed endings stay exactly as they were", () => {
    const text = "a\r\nb\nc\rd";
    const st = stateOf(text);
    const out = command(text, { from: 0, to: st.doc.length }, "task");
    expect(out.replace(/- \[ \] /g, "")).toBe(text);
  });
  it("lone CR documents", () => {
    expect(command("x\ry", { from: 0, to: 0 }, "heading")).toBe("## x\ry");
  });
  it("Enter in a CRLF list inserts a CRLF line and renumbers", () => {
    const text = "1. 하나\r\n2. 둘\r\n";
    const p = pos(text, "하나") + 2;
    expect(command(text, { from: p, to: p }, "enter")).toBe("1. 하나\r\n2. \r\n3. 둘\r\n");
  });
  it("Tab on selected CRLF lines", () => {
    const text = "- a\r\n- b";
    const st = stateOf(text);
    expect(command(text, { from: 0, to: st.doc.length }, "tab")).toBe("  - a\r\n  - b");
  });
  it("check toggles one character in a CRLF document", () => {
    const text = "- [ ] 우유\r\n- [ ] 계란\r\n";
    const p = pos(text, "계란");
    expect(command(text, { from: p, to: p }, "check")).toBe("- [ ] 우유\r\n- [x] 계란\r\n");
  });
});

describe("inserted text", () => {
  it("pasted line endings become the document's own", () => {
    expect(normalizeInsert(stateOf("a\r\nb"), "x\ny\rz\r\n")).toBe("x\r\ny\r\nz\r\n");
    expect(normalizeInsert(stateOf("a\nb"), "x\r\ny")).toBe("x\ny");
  });
});
