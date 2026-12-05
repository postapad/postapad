// Pure body edit operations (FORMAT.md §6): toggle a checkbox, resolve and
// unresolve a label. Each changes only the target bytes; everything else stays
// exact (line endings, BOM, Korean text). An index that does not exist, or an
// op that has nothing to do, returns the input unchanged.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { isCodeNote } from "../format/accessors";
import { MetadataEditError } from "../format/edit";
import { parseNote } from "../format/parse";
import { findCheckboxes } from "./checkboxes";
import { findLabelMatches, type LabelSet } from "./labels";

/** Writes a space or a lower-case `x` for the n-th checkbox of `body`. */
export function toggleCheckbox(body: string, index: number): string {
  const item = findCheckboxes(body)[index];
  if (!item) return body;
  return body.slice(0, item.offset) + (item.checked ? " " : "x") + body.slice(item.offset + 1);
}

/** Wraps the n-th label in `~~`; an already resolved label is left alone (resolving never removes text). */
export function resolveLabel(body: string, labelSet: LabelSet, index: number): string {
  const m = findLabelMatches(body, labelSet)[index];
  if (!m || m.resolved) return body;
  const next = `${body.slice(0, m.from)}~~${body.slice(m.from, m.to)}~~${body.slice(m.to)}`;
  // Neighbouring tildes can change how `~~` pairs up. Only write what reads back as
  // this label resolved and every other label unchanged; otherwise leave the text alone.
  const after = findLabelMatches(next, labelSet);
  const before = findLabelMatches(body, labelSet);
  const ok =
    after.length === before.length &&
    after.every((a, i) => a.resolved === (i === index || before[i]!.resolved));
  return ok ? next : body;
}

/** Removes a `~~` pair that wraps exactly the n-th label; anything else is left alone. */
export function unresolveLabel(body: string, labelSet: LabelSet, index: number): string {
  const m = findLabelMatches(body, labelSet)[index];
  if (!m?.wrap) return body;
  const next = body.slice(0, m.wrap.from) + body.slice(m.from, m.to) + body.slice(m.wrap.to);
  // Removing the pair can re-pair neighbouring tildes; refuse if any other label changes state.
  const before = findLabelMatches(body, labelSet);
  const after = findLabelMatches(next, labelSet);
  const ok =
    after.length === before.length &&
    after.every((a, i) => i === index || a.resolved === before[i]!.resolved);
  return ok ? next : body;
}

/** A name that can be written as `[name]`: not empty, no brackets, no line breaks (FORMAT.md 5.4). */
const writableName = (n: string): boolean => n !== "" && !/[[\]\r\n]/.test(n);

/** Result of renaming a label in a text: the new text and how many labels were renamed. */
export interface LabelRename {
  readonly text: string;
  readonly count: number;
}

/** The text of every `[text]` of `body` with no bracket or line break inside: each name a label could have. */
function bracketTexts(body: string): string[] {
  return [...new Set(Array.from(body.matchAll(/\[([^[\]\r\n]+)\]/g), (m) => m[1]!))];
}

/**
 * Renames every `[from]` and `~~[from]~~` label of `body` to `[to]`. Only the name between the brackets is
 * replaced, so a resolved label stays struck through and every other byte stays as it was. Code and link
 * text are not labels, so they are not touched. The text is left alone (count 0) when `from` and `to` are
 * the same name, when `to` cannot be written as a label, or when the result would not read back with every
 * bracketed name (as if each were a label) in the same place and state, `from` read as `to`: for example
 * `[to]` is also a link reference definition of the note, or `~~` in `to` would strike other labels through.
 * `[to]` already in the note is fine (the two labels merge).
 */
export function renameLabel(body: string, from: string, to: string): LabelRename {
  const nfc = (s: string) => s.normalize("NFC");
  const same = nfc(from) === nfc(to);
  const matches = same || !writableName(to) ? [] : findLabelMatches(body, [from]);
  if (matches.length === 0) return { text: body, count: 0 };
  const parts: string[] = [];
  let at = 0;
  for (const m of matches) {
    parts.push(body.slice(at, m.from + 1), to);
    at = m.to - 1;
  }
  parts.push(body.slice(at));
  const next = parts.join("");
  const before = findLabelMatches(body, bracketTexts(body));
  const after = findLabelMatches(next, bracketTexts(next));
  const ok =
    after.length === before.length &&
    after.every((a, i) => {
      const b = before[i]!;
      const name = nfc(b.name) === nfc(from) ? nfc(to) : nfc(b.name);
      return a.resolved === b.resolved && nfc(a.name) === name;
    });
  return ok ? { text: next, count: matches.length } : { text: body, count: 0 };
}

/**
 * Applies a body edit to a whole note text; the frontmatter and BOM are never touched. A code note has no
 * checkboxes or labels (FORMAT.md §6), so it is returned unchanged.
 */
function inNote(text: string, edit: (body: string) => string): string {
  const note = parseNote(text);
  if (note.readOnly !== null) {
    throw new MetadataEditError(note.readOnly, `The note is read-only (${note.readOnly}).`);
  }
  if (isCodeNote(note.metadata.known)) return text;
  const body = note.source.body;
  const next = edit(body);
  return next === body ? text : text.slice(0, text.length - body.length) + next;
}

/** `toggleCheckbox` on a whole note text. Throws `MetadataEditError` for a read-only note. */
export function toggleNoteCheckbox(text: string, index: number): string {
  return inNote(text, (b) => toggleCheckbox(b, index));
}

/** `resolveLabel` on a whole note text. Throws `MetadataEditError` for a read-only note. */
export function resolveNoteLabel(text: string, labelSet: LabelSet, index: number): string {
  return inNote(text, (b) => resolveLabel(b, labelSet, index));
}

/** `unresolveLabel` on a whole note text. Throws `MetadataEditError` for a read-only note. */
export function unresolveNoteLabel(text: string, labelSet: LabelSet, index: number): string {
  return inNote(text, (b) => unresolveLabel(b, labelSet, index));
}

/** `renameLabel` on a whole note text. Throws `MetadataEditError` for a read-only note. */
export function renameNoteLabel(text: string, from: string, to: string): LabelRename {
  let count = 0;
  const next = inNote(text, (b) => {
    const r = renameLabel(b, from, to);
    count = r.count;
    return r.text;
  });
  return { text: next, count };
}
