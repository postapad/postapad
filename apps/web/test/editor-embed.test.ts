// Embed model (editor/embed/embed-model.ts): block embeds in the line view, the insert and remove edits, and the
// exact text round trip of an attached file.
import { describe, expect, it } from "vitest";
import { formatEmbed } from "@postapad/core";
import { EditorState } from "@codemirror/state";
import { Decoration } from "@codemirror/view";
import { mapValue } from "../src/editor/embed/embed-extension";
import {
  blockEmbeds,
  decodeAttachmentText,
  encodeAttachmentText,
  insertEmbedEdit,
  removeLineEdit,
} from "../src/editor/embed/embed-model";
import { docText, documentFor, editToChanges } from "../src/editor/doc-text";
import type { FormatEdit } from "../src/editor/formatting";

const FM = "---\nid: 01JFDE0A1B2C3D4E5F6G7H8J9K\npostapad: 1\n---\n";

/** Applies an edit the way the editor does (new breaks take their region's ending) and returns the stored text. */
function apply(stored: string, edit: FormatEdit): string {
  const { doc, extension } = documentFor(stored);
  const state = EditorState.create({ doc, extensions: [extension] });
  const tr = state.update({ changes: state.changes(editToChanges(state, edit)) });
  return docText(tr.state);
}
const view = (s: string) => s.replace(/\r\n?/g, "\n");

describe("block embeds in the editor document", () => {
  it("finds block embeds with their line range; inline ones and the frontmatter are ignored", () => {
    const v = `${FM}# T\n\n  ![[a.txt]] \nsee ![[b.txt]]\n![[c.txt]]`;
    const blocks = blockEmbeds(v);
    expect(blocks.map((b) => [b.name, v.slice(b.lineFrom, b.lineTo)])).toEqual([
      ["a.txt", "  ![[a.txt]] "],
      ["c.txt", "![[c.txt]]"],
    ]);
    expect(blockEmbeds(`---\ntitle: "![[x.txt]]"\n---\nbody`)).toEqual([]);
  });
  it("follows the block structure: a setext heading line or a lazy continuation line is no box", () => {
    const names = (body: string) => blockEmbeds(`${FM}${body}`).map((b) => b.name);
    expect(names("![[h1.txt]]\n===\n")).toEqual([]);
    expect(names("Title\n![[h2.txt]]\n---\n")).toEqual([]);
    expect(names("> quoted\n![[lazy.txt]]\n")).toEqual([]);
    expect(names("- item\n![[lazy.txt]]\n")).toEqual([]);
    expect(names("> quoted\n\n![[after blank.txt]]\n")).toEqual(["after blank.txt"]);
    expect(names("text\n![[continued.txt]]\n\nmore\n")).toEqual(["continued.txt"]);
    expect(names("![[thematic.txt]]\n\n---\n")).toEqual(["thematic.txt"]);
  });
  it("never counts the BOM as part of the embed line", () => {
    const v = "﻿![[a.txt]]\n";
    expect(blockEmbeds(v)).toEqual([{ name: "a.txt", lineFrom: 1, lineTo: 11 }]);
  });
});

describe("inserting an embed", () => {
  const embed = formatEmbed("notes [1].txt");
  it("goes on a new line after the caret line, with that region's line ending", () => {
    const stored = `${FM}first\r\nsecond\r\n`;
    const v = view(stored);
    const at = v.indexOf("first") + 2;
    const edit = insertEmbedEdit(v, { from: at, to: at }, embed);
    expect(apply(stored, edit)).toBe(`${FM}first\r\n${embed}\r\nsecond\r\n`);
    expect(edit.selFrom).toBe(v.indexOf("first") + 5 + 1 + embed.length);
  });
  it("fills an empty caret line; a caret in the frontmatter means the body start", () => {
    const stored = `${FM}\nafter\n`;
    expect(apply(stored, insertEmbedEdit(view(stored), { from: 2, to: 2 }, embed))).toBe(
      `${FM}${embed}\nafter\n`,
    );
    const empty = FM;
    expect(apply(empty, insertEmbedEdit(empty, { from: 0, to: 0 }, embed))).toBe(`${FM}${embed}`);
  });
  it("after a last line without a newline", () => {
    const stored = `${FM}text`;
    expect(apply(stored, insertEmbedEdit(stored, { from: 0, to: stored.length }, embed))).toBe(
      `${FM}text\n${embed}`,
    );
  });
});

describe("removing an embed line", () => {
  it("removes the line and one line break, nothing else", () => {
    const stored = `${FM}a\r\n![[x.txt]]\r\nb`;
    const v = view(stored);
    const [b] = blockEmbeds(v);
    expect(apply(stored, removeLineEdit(v, b!.lineFrom, b!.lineTo))).toBe(`${FM}a\r\nb`);
    const last = `${FM}a\n![[x.txt]]`;
    const [c] = blockEmbeds(last);
    expect(apply(last, removeLineEdit(last, c!.lineFrom, c!.lineTo))).toBe(`${FM}a`);
  });
});

describe("attached text round trip", () => {
  it("keeps BOM, CRLF, lone CR, NFD and a missing final newline byte for byte", () => {
    const text = "﻿line 1\r\nline 2\rline 3\n한 한글 😀";
    const bytes = encodeAttachmentText(text);
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(decodeAttachmentText(bytes)).toBe(text);
    expect(Array.from(encodeAttachmentText(decodeAttachmentText(bytes)!))).toEqual(
      Array.from(bytes),
    );
    // The editor document keeps the exact endings too.
    const { doc, extension } = documentFor(text);
    expect(docText(EditorState.create({ doc, extensions: [extension] }))).toBe(text);
  });
  it("refuses bytes that are not UTF-8", () => {
    expect(decodeAttachmentText(new Uint8Array([0x61, 0xff, 0x62]))).toBeNull();
    expect(decodeAttachmentText(new Uint8Array([0xed, 0xa0, 0x80]))).toBeNull(); // a surrogate
  });
});

describe("block positions while composing", () => {
  it("move with the text, so the Backspace guard never acts on a line that is not after a box", () => {
    const v = "intro\n![[a.png]]\nafter\n";
    const [b] = blockEmbeds(v);
    const value = { deco: Decoration.none, blocks: [b!], replaced: new Set([b!.lineFrom]) };
    // Composed text before the box: everything after it moves on.
    const state = EditorState.create({ doc: v });
    const changes = state.changes({ from: 5, insert: "한글" });
    const next = mapValue(value, changes);
    const text = changes.apply(state.doc).toString();
    expect(next.blocks).toEqual(blockEmbeds(text));
    expect([...next.replaced]).toEqual([blockEmbeds(text)[0]!.lineFrom]);
    expect(text.slice(next.blocks[0]!.lineTo + 1)).toBe("after\n");
  });
});
