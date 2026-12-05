import { describe, expect, it } from "vitest";
import { splitForEditor } from "../src/editor/note-split";
import { nowStamp, stampPrefix, updatedRaw } from "../src/editor/updated-stamp";

const AT = "2026-12-06T09:30:05+09:00";
const ID = "01JEZ8K3M4N5P6Q7R8S9T0VWXY";
const BOM = String.fromCharCode(0xfeff);

/** Applies a stamp to a whole note text the way the editor does: prefix only, body untouched. */
function stampText(text: string, at = AT): string {
  const { prefix, body } = splitForEditor(text);
  const next = stampPrefix(prefix, at);
  return (next ?? prefix) + body;
}

/** Only the `updated` value bytes differ between `before` and `after`. */
function onlyValueChanged(before: string, after: string, oldValue: string, at = AT): void {
  const i = before.indexOf(oldValue);
  expect(i).toBeGreaterThan(-1);
  expect(after).toBe(before.slice(0, i) + at + before.slice(i + oldValue.length));
}

describe("stampPrefix", () => {
  it("changes only the value of an existing updated line (LF, Korean body)", () => {
    const text =
      `---\nid: ${ID}\ncreated: 2026-12-05T10:00:00+09:00\n` +
      `updated: 2026-12-05T10:00:00+09:00\npostapad: 1\n---\n본문 안녕\n---\nnot frontmatter\n`;
    onlyValueChanged(
      text,
      stampText(text),
      "2026-12-05T10:00:00+09:00\npostapad",
      AT + "\npostapad",
    );
    expect(stampText(text).endsWith("본문 안녕\n---\nnot frontmatter\n")).toBe(true);
  });

  it("keeps CRLF, a BOM, spacing, a trailing comment and unknown keys byte-exact", () => {
    const text =
      `${BOM}---\r\nid: ${ID}\r\nupdated:\t 2026-12-05T01:00:00Z   # set by sync\r\n` +
      `custom: {a: 1}\r\n# a comment\r\n---\r\nbody\r\n`;
    const out = stampText(text);
    expect(out).toBe(
      `${BOM}---\r\nid: ${ID}\r\nupdated:\t ${AT}   # set by sync\r\n` +
        `custom: {a: 1}\r\n# a comment\r\n---\r\nbody\r\n`,
    );
  });

  it("keeps a closing line without a newline and an empty body", () => {
    const text = `---\nid: ${ID}\nupdated: 2026-12-05T10:00:00+09:00\n---`;
    expect(stampText(text)).toBe(`---\nid: ${ID}\nupdated: ${AT}\n---`);
  });

  it("inserts a missing updated key at its canonical place with the file's line ending", () => {
    const text = `---\r\nid: ${ID}\r\ncreated: 2026-12-05T10:00:00+09:00\r\ntitle: Plan\r\n---\r\nx`;
    expect(stampText(text)).toBe(
      `---\r\nid: ${ID}\r\ncreated: 2026-12-05T10:00:00+09:00\r\nupdated: ${AT}\r\ntitle: Plan\r\n---\r\nx`,
    );
  });

  it("returns null for the same value (nothing to write)", () => {
    const text = `---\nid: ${ID}\nupdated: ${AT}\n---\nbody`;
    expect(stampPrefix(splitForEditor(text).prefix, AT)).toBeNull();
  });

  it("never creates frontmatter and never touches invalid frontmatter", () => {
    for (const text of [
      "plain body\n",
      `${BOM}plain`,
      "---\nunclosed\nbody",
      "---\n- a list\n---\nbody", // not a mapping: invalid, kept as text
      "---\nupdated: 1\nupdated: 2\n---\nbody", // duplicate keys
      "---\nid: not-a-ulid\nupdated: 2026-12-05T10:00:00+09:00\n---\nbody", // invalid id
    ]) {
      expect(stampPrefix(splitForEditor(text).prefix, AT)).toBeNull();
      expect(stampText(text)).toBe(text);
    }
  });

  it("never rewrites a note of a newer format version", () => {
    const text = `---\nid: ${ID}\nupdated: 2026-12-05T10:00:00+09:00\npostapad: 999\n---\nbody`;
    expect(stampPrefix(splitForEditor(text).prefix, AT)).toBeNull();
  });
});

describe("updatedRaw", () => {
  it("returns the raw updated lines, or undefined", () => {
    expect(updatedRaw(`---\nupdated: x # c\nid: ${ID}\n---\n`)).toBe("updated: x # c\n");
    expect(updatedRaw(`---\nid: ${ID}\n---\n`)).toBeUndefined();
    expect(updatedRaw("")).toBeUndefined();
  });
});

describe("nowStamp", () => {
  it("writes whole seconds and the given offset", () => {
    const at = new Date(Date.UTC(2026, 11, 6, 0, 30, 5, 999));
    expect(nowStamp(() => at, 540)).toBe(AT);
    expect(nowStamp(() => at, 0)).toBe("2026-12-06T00:30:05+00:00");
  });
});
