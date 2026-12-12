import { describe, expect, it } from "vitest";
import { createNoteText } from "../format/edit";
import { isBlankText, isPristine } from "./pristine";

const ID = "01HZX0000000000000000000A1";
const fresh = (body = ""): string =>
  createNoteText(
    { id: ID as never, created: "2026-12-12T10:00:00+09:00", updated: "2026-12-12T10:00:00+09:00" },
    body,
  );

describe("isPristine", () => {
  it("accepts a note exactly as Postapad creates it", () => {
    expect(isPristine(fresh())).toBe(true);
  });
  it("accepts a body of only whitespace of every kind", () => {
    for (const body of ["\n", "   \n\n", "\t\r\n", " 　 ", "\u0085"]) {
      expect(isPristine(fresh(body))).toBe(true);
    }
  });
  it("accepts BOM and CRLF frontmatter", () => {
    const crlf = `---\r\nid: ${ID}\r\ncreated: 2026-12-12T10:00:00+09:00\r\n---\r\n\r\n`;
    expect(isPristine(crlf)).toBe(true);
    expect(isPristine("﻿" + crlf)).toBe(true);
  });
  it("rejects any visible character in the body", () => {
    for (const body of ["a", "\n\n a \n", "#", "​", "﻿", "- [ ]", "[[x]]"]) {
      expect(isPristine(fresh(body))).toBe(false);
    }
  });
  it("rejects other frontmatter keys, known or unknown", () => {
    const base = `---\nid: ${ID}\n`;
    for (const extra of [
      "title: x\n",
      "topics: [a]\n",
      "labels:\n  - a\n",
      "due: 2026-12-20\n",
      "color: red\n",
      "pinned: true\n",
      "archived: true\n",
      "foo: bar\n",
      "ai-chat: 01HZX0000000000000000000A2\n",
    ]) {
      expect(isPristine(`${base}${extra}---\n`)).toBe(false);
    }
  });
  it("rejects invalid values of generated keys and invalid frontmatter", () => {
    expect(isPristine(`---\nid: not-an-id\n---\n`)).toBe(false);
    expect(isPristine(`---\nid: ${ID}\ncreated: [oops\n---\n`)).toBe(false);
    expect(isPristine(`---\nid: ${ID}\n`)).toBe(false); // never closed
  });
  it("rejects a note without frontmatter, even when empty", () => {
    expect(isPristine("")).toBe(false);
    expect(isPristine("\n\n")).toBe(false);
  });
  it("rejects a note of an unsupported format version", () => {
    expect(isPristine(`---\nid: ${ID}\npostapad: 999\n---\n`)).toBe(false);
  });
});

describe("isBlankText", () => {
  it("is whitespace only, by the format's definition", () => {
    expect(isBlankText("")).toBe(true);
    expect(isBlankText(" \n\t　")).toBe(true);
    expect(isBlankText("a")).toBe(false);
    expect(isBlankText("​")).toBe(false);
  });
});
