// Table structure edits (add / remove row and column) and cell inline rendering: pure model plus the editor's
// document model (exact line endings, doc-text.ts). Untouched rows stay byte-exact; ragged rows stay ragged.
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { fullModeExtensions, fullModeField } from "../src/editor/full/full-extension";
import {
  insertColumnChanges,
  insertRowChanges,
  parseTable,
  removeColumnChanges,
  removeRowChanges,
  cellChange,
  type TextChange,
} from "../src/editor/full/table";
import { isPlainInline, parseInline } from "../src/editor/full/table-inline";
import { docText, documentFor } from "../src/editor/doc-text";
import { labelsExtension } from "../src/editor/cm-extensions";

const apply = (text: string, changes: TextChange[]) => {
  let out = text;
  for (const c of [...changes].sort((a, b) => b.from - a.from))
    out = out.slice(0, c.from) + c.insert + out.slice(c.to);
  return out;
};
const model = (text: string) => parseTable(text, 0, text.replace(/\r?\n$/, "").length);

/** The editor document model: the changes go through a real state with per-line endings. */
function viaEditor(text: string, pick: (m: ReturnType<typeof model>) => TextChange[]): string {
  const { doc, extension } = documentFor(text);
  const field = fullModeField({ composing: false });
  const state = EditorState.create({
    doc,
    extensions: [extension, labelsExtension([]), fullModeExtensions(field)],
  });
  const m = state.field(field).tables[0]!;
  return docText(state.update({ changes: pick(m) }).state);
}

const T = "| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n";

describe("table rows", () => {
  it("inserts an empty row after a row and leaves every other byte alone", () => {
    expect(apply(T, insertRowChanges(model(T), 1))).toBe(
      "| a | b |\n| - | - |\n| 1 | 2 |\n|  |  |\n| 3 | 4 |\n",
    );
    expect(apply(T, insertRowChanges(model(T), 2))).toBe(T.replace(/\n$/, "\n|  |  |\n"));
    // After the header: the new row is the first data row, below the delimiter row.
    expect(apply(T, insertRowChanges(model(T), 0))).toBe(
      "| a | b |\n| - | - |\n|  |  |\n| 1 | 2 |\n| 3 | 4 |\n",
    );
  });
  it("gives a table without outer pipes an unambiguous new row", () => {
    const bare = "a | b\n--|--\n1 | 2";
    const out = apply(bare, insertRowChanges(parseTable(bare, 0, bare.length), 1));
    expect(out).toBe("a | b\n--|--\n1 | 2\n|  |  |");
    const again = parseTable(out, 0, out.length);
    expect(again.rows.map((r) => r.length)).toEqual([2, 2, 2]);
  });
  it("removes a data row with its preceding break; the header cannot be removed", () => {
    expect(apply(T, removeRowChanges(model(T), 1))).toBe("| a | b |\n| - | - |\n| 3 | 4 |\n");
    expect(apply(T, removeRowChanges(model(T), 2))).toBe("| a | b |\n| - | - |\n| 1 | 2 |\n");
    expect(removeRowChanges(model(T), 0)).toEqual([]);
  });
  it("keeps CRLF and mixed endings in the editor document model", () => {
    const crlf = "앞\r\n\r\n| 이름 | 수량 |\r\n|:--|--:|\r\n| 사과 | 3 |\r\n뒤";
    expect(viaEditor(crlf, (m) => insertRowChanges(m, 1))).toBe(
      "앞\r\n\r\n| 이름 | 수량 |\r\n|:--|--:|\r\n| 사과 | 3 |\r\n|  |  |\r\n뒤",
    );
    expect(viaEditor(crlf, (m) => insertRowChanges(m, 0))).toBe(
      "앞\r\n\r\n| 이름 | 수량 |\r\n|:--|--:|\r\n|  |  |\r\n| 사과 | 3 |\r\n뒤",
    );
    const two = "| a | b |\r\n| - | - |\r\n| 1 | 2 |\r\n| 3 | 4 |";
    expect(viaEditor(two, (m) => removeRowChanges(m, 1))).toBe(
      "| a | b |\r\n| - | - |\r\n| 3 | 4 |",
    );
    const mixed = "| a | b |\n| - | - |\r\n| 1 | 2 |\n| 3 | 4 |";
    expect(viaEditor(mixed, (m) => removeRowChanges(m, 1))).toBe("| a | b |\n| - | - |\n| 3 | 4 |");
  });
  it("the raw-text model reads CRLF endings too", () => {
    const crlf = "| a | b |\r\n| - | - |\r\n| 1 | 2 |";
    expect(apply(crlf, insertRowChanges(model(crlf), 1))).toBe(crlf + "\r\n|  |  |");
  });
});

describe("table columns", () => {
  it("inserts an empty column after a column in every row", () => {
    expect(apply(T, insertColumnChanges(model(T), 0))).toBe(
      "| a |  | b |\n| - | --- | - |\n| 1 |  | 2 |\n| 3 |  | 4 |\n",
    );
    expect(apply(T, insertColumnChanges(model(T), 1))).toBe(
      "| a | b |  |\n| - | - | --- |\n| 1 | 2 |  |\n| 3 | 4 |  |\n",
    );
  });
  it("a column inserted at the end of a pipeless table stays a column", () => {
    const bare = "a | b\n--|--\n1 | 2";
    const out = apply(bare, insertColumnChanges(parseTable(bare, 0, bare.length), 1));
    const m = parseTable(out, 0, out.length);
    expect(m.rows.map((r) => r.map((c) => c.text))).toEqual([
      ["a", "b", ""],
      ["1", "2", ""],
    ]);
    expect(m.delim).toHaveLength(3);
  });
  it("removes a column with one neighbouring separator", () => {
    expect(apply(T, removeColumnChanges(model(T), 0))).toBe("| b |\n| - |\n| 2 |\n| 4 |\n");
    expect(apply(T, removeColumnChanges(model(T), 1))).toBe("| a |\n| - |\n| 1 |\n| 3 |\n");
    const three = "| a | b | c |\n|:-|-:|--|\n| 1 | 2 | 3 |";
    expect(apply(three, removeColumnChanges(model(three), 1))).toBe(
      "| a | c |\n|:-|--|\n| 1 | 3 |",
    );
  });
  it("never removes the last column", () => {
    const one = "| a |\n| - |\n| 1 |";
    expect(removeColumnChanges(model(one), 0)).toEqual([]);
  });
  it("leaves ragged rows alone and keeps them ragged", () => {
    const ragged = "| a | b | c |\n| - | - | - |\n| 1 |\n| 3 | 4 | 5 |";
    expect(apply(ragged, insertColumnChanges(model(ragged), 2))).toBe(
      "| a | b | c |  |\n| - | - | - | --- |\n| 1 |\n| 3 | 4 | 5 |  |",
    );
    expect(apply(ragged, removeColumnChanges(model(ragged), 2))).toBe(
      "| a | b |\n| - | - |\n| 1 |\n| 3 | 4 |",
    );
    expect(apply(ragged, removeColumnChanges(model(ragged), 0))).toBe(
      "| b | c |\n| - | - |\n|  |\n| 4 | 5 |",
    );
  });
  it("is exact in a CRLF Korean note", () => {
    const text = "| 이름 | 수량 |\r\n|:--|--:|\r\n| 사과 | 3 |\r\n\r\n끝";
    expect(viaEditor(text, (m) => removeColumnChanges(m, 0))).toBe(
      "| 수량 |\r\n|--:|\r\n| 3 |\r\n\r\n끝",
    );
    expect(viaEditor(text, (m) => insertColumnChanges(m, 0))).toBe(
      "| 이름 |  | 수량 |\r\n|:--|---|--:|\r\n| 사과 |  | 3 |\r\n\r\n끝",
    );
  });
});

describe("cell edits typed one key at a time", () => {
  it("each keystroke replaces only the cell's own range (Korean, pipes, blanks)", () => {
    let text = "| 이름 | 수량 |\r\n| - | - |\r\n|  | 3 |\r\n";
    const { doc, extension } = documentFor(text);
    const field = fullModeField({ composing: false });
    let state = EditorState.create({
      doc,
      extensions: [extension, labelsExtension([]), fullModeExtensions(field)],
    });
    for (const value of ["ㅎ", "하", "한", "한글", "한글|"]) {
      const cell = state.field(field).tables[0]!.rows[1]![0]!;
      state = state.update({ changes: cellChange(cell, value) }).state;
    }
    text = docText(state);
    expect(text).toBe("| 이름 | 수량 |\r\n| - | - |\r\n| 한글\\| | 3 |\r\n");
    expect(state.field(field).tables[0]!.rows[1]![0]!.text).toBe("한글|");
  });
});

describe("cell inline rendering", () => {
  const kinds = (s: string) => parseInline(s).map((n) => n.type);
  it("parses strong, emphasis, strikethrough, code and links; keeps the rest literal", () => {
    expect(kinds("**굵게** *기울임* ~~취소~~ `code`")).toEqual([
      "strong",
      "text",
      "em",
      "text",
      "del",
      "text",
      "code",
    ]);
    expect(parseInline("[링크](https://e.com)")).toEqual([
      { type: "link", url: "https://e.com", children: [{ type: "text", text: "링크" }] },
    ]);
    expect(parseInline("snake_case_name")).toEqual([{ type: "text", text: "snake_case_name" }]);
    expect(parseInline("2 * 3 * 4")).toEqual([{ type: "text", text: "2 * 3 * 4" }]);
    expect(parseInline("\\*not\\* a | b")).toEqual([{ type: "text", text: "*not* a | b" }]);
    expect(parseInline("`a *b* c`")).toEqual([{ type: "code", text: "a *b* c" }]);
    expect(parseInline("**open")).toEqual([{ type: "text", text: "**open" }]);
  });
  it("plain text is reported as plain (the raw view then needs no swap)", () => {
    expect(isPlainInline(parseInline("한글 plain"), "한글 plain")).toBe(true);
    expect(isPlainInline(parseInline("**x**"), "**x**")).toBe(false);
    expect(isPlainInline(parseInline(""), "")).toBe(true);
  });
});

describe("cell text round trip", () => {
  const BS = String.fromCharCode(92);
  it("a backslash before a pipe reads back literally; a plain pipe is escaped once", () => {
    const values = [
      `C:${BS}|`,
      `a${BS}${BS}|b`,
      "a|b",
      `x${BS}y`,
      `${BS}`,
      `end${BS}`,
      "한글|표",
      "||",
    ];
    for (const v of values) {
      const text = "| h |\n| - |\n|  |\n";
      const m = parseTable(text, 0, text.length - 1);
      const next = apply(text, [cellChange(m.rows[1]![0]!, v)]);
      const again = parseTable(next, 0, next.length - 1);
      expect(again.rows.length, v).toBe(2);
      expect(again.rows[1], v).toHaveLength(1);
      expect(again.rows[1]![0]!.text, v).toBe(v);
    }
    const m = parseTable("| h |\n| - |\n|  |\n", 0, 17);
    expect(cellChange(m.rows[1]![0]!, "a|b").insert).toBe(`a${BS}|b`);
  });
});
