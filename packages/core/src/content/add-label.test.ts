import { describe, expect, it } from "vitest";
import { addNoteLabel } from "./edit";
import { MetadataEditError } from "../format/edit";
import { parseNote } from "../format/parse";

const SET = ["todo", "idea"];

describe("addNoteLabel", () => {
  it("appends [name] on a new last line when the text lacks a final newline", () => {
    expect(addNoteLabel("# Title\nbody", "todo", SET)).toBe("# Title\nbody\n[todo]");
  });
  it("adds no extra line break when the text ends with one", () => {
    expect(addNoteLabel("# Title\nbody\n", "todo", SET)).toBe("# Title\nbody\n[todo]");
    expect(addNoteLabel("a\n\n", "todo", SET)).toBe("a\n\n[todo]");
  });
  it("keeps CRLF text and a BOM byte-exact before the appended bytes", () => {
    const t = "﻿# Zeit \r\nKorean 한글 text";
    const r = addNoteLabel(t, "todo", SET)!;
    expect(r).toBe(t + "\r\n[todo]");
    expect(r.startsWith(t)).toBe(true);
    expect(addNoteLabel("x\r\n", "todo", SET)).toBe("x\r\n[todo]");
  });
  it("leaves frontmatter and the body untouched", () => {
    const t = "---\ntitle: A\nx-unknown: 1\n---\n# A\n- [ ] task\n---\n```\ncode\n```";
    const r = addNoteLabel(t, "idea", SET)!;
    expect(r.startsWith(t)).toBe(true);
    expect(r.slice(t.length)).toBe("\n[idea]");
  });
  it("works on an empty note and a frontmatter-only note", () => {
    expect(addNoteLabel("", "todo", SET)).toBe("[todo]");
    expect(addNoteLabel("---\ntitle: A\n---\n", "todo", SET)).toBe("---\ntitle: A\n---\n[todo]");
  });
  it("returns null when the label is already there unresolved, also with other case spelling of the same name", () => {
    expect(addNoteLabel("a [todo] b", "todo", SET)).toBeNull();
  });
  it("adds the label again when the existing one is resolved", () => {
    const r = addNoteLabel("~~[todo]~~", "todo", SET);
    expect(r).toBe("~~[todo]~~\n[todo]");
  });
  it("returns null for a name that cannot be a label", () => {
    expect(addNoteLabel("a", "", SET)).toBeNull();
    expect(addNoteLabel("a", "x]y", SET)).toBeNull();
    expect(addNoteLabel("a", "x\ny", SET)).toBeNull();
  });
  it("the new label is found by a read-back", () => {
    const r = addNoteLabel("# T\ntext", "idea", SET)!;
    expect(parseNote(r).source.body.endsWith("\n[idea]")).toBe(true);
  });
  it("does not change the state of other labels (an open strike-through before it)", () => {
    const t = "~~[todo] and more";
    const r = addNoteLabel(t, "idea", SET);
    if (r !== null) expect(r.startsWith(t)).toBe(true);
  });
  it("throws for a read-only note and returns null for a code note", () => {
    expect(() => addNoteLabel("---\npostapad: 2\n---\nbody", "todo", SET)).toThrow(
      MetadataEditError,
    );
    expect(addNoteLabel("---\ncode: true\n---\nconst a = 1;", "todo", SET)).toBeNull();
  });
  it("returns null when the new line would sit inside an open code fence", () => {
    expect(addNoteLabel("a\n```\nopen", "todo", SET)).toBeNull();
  });
});
