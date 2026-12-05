// Pure body edit operations (FORMAT.md §6): toggle a checkbox, resolve and
// unresolve a label. Each changes only the target bytes; everything else stays
// exact (line endings, BOM, Korean text). An index that does not exist, or an
// op that has nothing to do, returns the input unchanged.
// Pure TypeScript: no DOM, Node or Electron APIs.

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

/** Applies a body edit to a whole note text; the frontmatter and BOM are never touched. */
function inNote(text: string, edit: (body: string) => string): string {
  const note = parseNote(text);
  if (note.readOnly !== null) {
    throw new MetadataEditError(note.readOnly, `The note is read-only (${note.readOnly}).`);
  }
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
