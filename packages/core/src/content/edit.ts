// Pure body edit operations (FORMAT.md §6): toggle a checkbox, resolve and
// unresolve a label. Each changes only the target bytes; everything else stays
// exact (line endings, BOM, Korean text). An index that does not exist, or an
// op that has nothing to do, returns the input unchanged.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { isCodeNote } from "../format/accessors";
import { MetadataEditError } from "../format/edit";
import { parseNote } from "../format/parse";
import { findCheckboxes } from "./checkboxes";
import { findLabelMatches, noteLabelSet, type LabelSet } from "./labels";
import { recurrenceInsert } from "./recurrence";
import { STAMP_MARK, isStampTime } from "./stamps";
import { applyChanges, type TextChange } from "./text-change";

export { applyChanges, type TextChange };

interface ItemState {
  readonly checkboxes: readonly { checked: boolean; at: string | null }[];
  readonly labels: readonly { resolved: boolean; at: string | null }[];
}

/** State and stamp of every checkbox and label, the read-back of FORMAT.md §6.4. */
function snapshot(body: string, labelSet: LabelSet): ItemState {
  return {
    checkboxes: findCheckboxes(body).map((c) => ({ checked: c.checked, at: c.resolvedAt })),
    labels: findLabelMatches(body, labelSet).map((l) => ({
      resolved: l.resolved,
      at: l.resolvedAt,
    })),
  };
}

/** True when `next` reads back as `before` except the target (kind and index) in `want`. */
function readsBack(
  before: ItemState,
  next: ItemState,
  kind: "checkbox" | "label",
  index: number,
  want: { state: boolean; at: string | null },
): boolean {
  if (next.checkboxes.length !== before.checkboxes.length) return false;
  if (next.labels.length !== before.labels.length) return false;
  for (let i = 0; i < before.checkboxes.length; i++) {
    const b = before.checkboxes[i]!;
    const a = next.checkboxes[i]!;
    const w = kind === "checkbox" && i === index ? { checked: want.state, at: want.at } : b;
    if (a.checked !== w.checked || a.at !== w.at) return false;
  }
  for (let i = 0; i < before.labels.length; i++) {
    const b = before.labels[i]!;
    const a = next.labels[i]!;
    const w = kind === "label" && i === index ? { resolved: want.state, at: want.at } : b;
    if (a.resolved !== w.resolved || a.at !== w.at) return false;
  }
  return true;
}

/**
 * Changes that toggle the n-th checkbox of `body`: the state character and, when it reads back, the
 * stamp (FORMAT.md §6.4). `at` is the time to write when checking (absent or invalid: no stamp);
 * unchecking removes the item's stamp. `labelSet` is only used to verify that no label changes.
 */
function stateChanges(
  body: string,
  index: number,
  at?: string | null,
  labelSet: LabelSet = [],
): TextChange[] {
  const item = findCheckboxes(body)[index];
  if (!item) return [];
  const state: TextChange = {
    from: item.offset,
    to: item.offset + 1,
    insert: item.checked ? " " : "x",
  };
  let stamped: TextChange | null = null;
  const checking = !item.checked;
  if (checking && at != null && isStampTime(at)) {
    if (item.leftover) {
      stamped = { from: item.leftover.timeFrom, to: item.leftover.to, insert: at };
    } else {
      const blankBefore = (p: number): boolean => body[p - 1] === " " || body[p - 1] === "\t";
      let tail = item.lineEnd;
      while (tail > item.offset + 1 && blankBefore(tail)) tail--;
      if (tail === item.lineEnd) {
        let n = 0;
        while (tail - n > item.offset + 2 && body[tail - n - 1] === "\\") n++;
        if (n % 2 === 1) {
          // Before the hard-break backslash and the spaces and tabs before it, so that the stamp
          // starts at the space it writes and unchecking gives back the original bytes.
          tail--;
          while (tail > item.offset + 2 && blankBefore(tail)) tail--;
        }
      }
      stamped = { from: tail, to: tail, insert: ` ${STAMP_MARK} ${at}` };
    }
  } else if (!checking && item.stamp) {
    stamped = { from: item.stamp.from, to: item.stamp.to, insert: "" };
  }
  if (!stamped) return [state];
  const changes = [state, stamped];
  const want = { state: checking, at: checking ? at! : null };
  const ok = readsBack(
    snapshot(body, labelSet),
    snapshot(applyChanges(body, changes), labelSet),
    "checkbox",
    index,
    want,
  );
  return ok ? changes : [state];
}

/**
 * `stateChanges` and, when the checked task is a recurring one (`🔁 every week`, FORMAT.md §6.8) with a
 * due, a new open line above it for the next occurrence, when the result reads back (one more checkbox, the
 * new one open at the target's index, the target checked). `doneAt` is when the task was done, the base of a
 * `when done` rule; it is separate from `at` because the stamp may be off (`at` null) while the done time is
 * still known. Absent or invalid: `at` is used.
 */
export function toggleCheckboxChanges(
  body: string,
  index: number,
  at?: string | null,
  labelSet: LabelSet = [],
  doneAt?: string | null,
): TextChange[] {
  const base = stateChanges(body, index, at, labelSet);
  const item = findCheckboxes(body)[index];
  if (!item || item.checked || base.length === 0) return base;
  const done =
    doneAt != null && isStampTime(doneAt) ? doneAt : at != null && isStampTime(at) ? at : null;
  const next = recurrenceInsert(body, item, done);
  if (!next) return base;
  const changes = [next, ...base];
  const boxes = findCheckboxes(applyChanges(body, changes));
  const ok =
    boxes.length === findCheckboxes(body).length + 1 &&
    boxes[index]?.checked === false &&
    boxes[index + 1]?.checked === true;
  return ok ? changes : base;
}

/** Writes a space or a lower-case `x` for the n-th checkbox of `body` (and its stamp, see `toggleCheckboxChanges`). */
export function toggleCheckbox(
  body: string,
  index: number,
  at?: string | null,
  labelSet: LabelSet = [],
  doneAt?: string | null,
): string {
  return applyChanges(body, toggleCheckboxChanges(body, index, at, labelSet, doneAt));
}

/**
 * Changes that wrap the n-th label in `~~` and, when `at` is a valid time and it reads back, stamp it
 * right after the closing `~~` (a left-over stamp there gets the new time). An already resolved label
 * is left alone (resolving never removes text); an edit that would not read back gives no changes.
 */
export function resolveLabelChanges(
  body: string,
  labelSet: LabelSet,
  index: number,
  at?: string | null,
): TextChange[] {
  const before = findLabelMatches(body, labelSet);
  const m = before[index];
  if (!m || m.resolved) return [];
  const open: TextChange = { from: m.from, to: m.from, insert: "~~" };
  const plain: TextChange[] = [open, { from: m.to, to: m.to, insert: "~~" }];
  if (at != null && isStampTime(at)) {
    // A stamp after the label is a left-over to refresh, unless it is a checked task's own stamp.
    const left =
      m.after && !findCheckboxes(body).some((c) => c.stamp?.from === m.after!.from)
        ? m.after
        : null;
    const stamped: TextChange[] = left
      ? [
          open,
          { from: m.to, to: m.to, insert: "~~" },
          { from: left.timeFrom, to: left.to, insert: at },
        ]
      : [open, { from: m.to, to: m.to, insert: `~~ ${STAMP_MARK} ${at}` }];
    const ok = readsBack(
      snapshot(body, labelSet),
      snapshot(applyChanges(body, stamped), labelSet),
      "label",
      index,
      { state: true, at },
    );
    if (ok) return stamped;
  }
  // Neighbouring tildes can change how `~~` pairs up. Only write what reads back as
  // this label resolved and every other label unchanged; otherwise leave the text alone.
  const after = findLabelMatches(applyChanges(body, plain), labelSet);
  const ok =
    after.length === before.length &&
    after.every((a, i) => a.resolved === (i === index || before[i]!.resolved));
  return ok ? plain : [];
}

/** Wraps the n-th label in `~~` (see `resolveLabelChanges`). */
export function resolveLabel(
  body: string,
  labelSet: LabelSet,
  index: number,
  at?: string | null,
): string {
  return applyChanges(body, resolveLabelChanges(body, labelSet, index, at));
}

/**
 * Changes that remove a `~~` pair that wraps exactly the n-th label, with the label's stamp when that
 * reads back; anything else gives no changes.
 */
export function unresolveLabelChanges(
  body: string,
  labelSet: LabelSet,
  index: number,
): TextChange[] {
  const before = findLabelMatches(body, labelSet);
  const m = before[index];
  if (!m?.wrap) return [];
  const head: TextChange = { from: m.wrap.from, to: m.from, insert: "" };
  const plain: TextChange[] = [head, { from: m.to, to: m.wrap.to, insert: "" }];
  if (m.stamp) {
    const stamped: TextChange[] = [head, { from: m.to, to: m.stamp.to, insert: "" }];
    const ok = readsBack(
      snapshot(body, labelSet),
      snapshot(applyChanges(body, stamped), labelSet),
      "label",
      index,
      { state: false, at: null },
    );
    if (ok) return stamped;
  }
  // Removing the pair can re-pair neighbouring tildes; refuse if any other label changes state.
  const after = findLabelMatches(applyChanges(body, plain), labelSet);
  const ok =
    after.length === before.length &&
    after.every((a, i) => i === index || a.resolved === before[i]!.resolved);
  return ok ? plain : [];
}

/** Removes a `~~` pair that wraps exactly the n-th label (see `unresolveLabelChanges`). */
export function unresolveLabel(body: string, labelSet: LabelSet, index: number): string {
  return applyChanges(body, unresolveLabelChanges(body, labelSet, index));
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
  return renameLabelIn(body, from, to, 0, body.length);
}

/**
 * `renameLabel` restricted to the labels that start in `[rangeFrom, rangeTo)` of `body` (for example one
 * line): labels outside the range keep their name, and the read-back check expects exactly that.
 */
export function renameLabelIn(
  body: string,
  from: string,
  to: string,
  rangeFrom: number,
  rangeTo: number,
): LabelRename {
  const nfc = (s: string) => s.normalize("NFC");
  const inRange = (at: number): boolean => at >= rangeFrom && at < rangeTo;
  const same = nfc(from) === nfc(to);
  const matches =
    same || !writableName(to) ? [] : findLabelMatches(body, [from]).filter((m) => inRange(m.from));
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
      const renamed = nfc(b.name) === nfc(from) && inRange(b.from);
      const name = renamed ? nfc(to) : nfc(b.name);
      return a.resolved === b.resolved && nfc(a.name) === name;
    });
  return ok ? { text: next, count: matches.length } : { text: body, count: 0 };
}

/**
 * Applies a body edit to a whole note text; the frontmatter and BOM are never touched. A code note has no
 * checkboxes or labels (FORMAT.md §6), so it is returned unchanged.
 */
function inNote(
  text: string,
  edit: (body: string, labelSet: LabelSet) => string,
  labelSet: LabelSet = [],
): string {
  const note = parseNote(text);
  if (note.readOnly !== null) {
    throw new MetadataEditError(note.readOnly, `The note is read-only (${note.readOnly}).`);
  }
  if (isCodeNote(note.metadata.known)) return text;
  const body = note.source.body;
  // The note's label set is the vault's plus its own local labels (FORMAT.md §6.2).
  const next = edit(body, noteLabelSet(note.metadata.known, labelSet));
  return next === body ? text : text.slice(0, text.length - body.length) + next;
}

/**
 * Appends `[name]` on a new last line of the body (the line break style of the text is kept). Null when the
 * name cannot be written as a label, the note is a code note, or the note already has that label unresolved.
 * Everything before the appended bytes stays exact. Throws `MetadataEditError` for a read-only note.
 */
export function addNoteLabel(text: string, name: string, labelSet: LabelSet): string | null {
  if (!writableName(name)) return null;
  const note = parseNote(text);
  if (note.readOnly !== null) {
    throw new MetadataEditError(note.readOnly, `The note is read-only (${note.readOnly}).`);
  }
  if (isCodeNote(note.metadata.known)) return null;
  const nfc = (s: string) => s.normalize("NFC");
  const body = note.source.body;
  const set = [...noteLabelSet(note.metadata.known, labelSet), name];
  const before = findLabelMatches(body, set);
  if (before.some((m) => !m.resolved && nfc(m.name) === nfc(name))) return null;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const next = text + (text === "" || /[\r\n]$/.test(text) ? "" : eol) + "[" + name + "]";
  // The new line must read back as one more label and leave every other label as it was.
  const after = findLabelMatches(parseNote(next).source.body, set);
  const ok =
    after.length === before.length + 1 &&
    before.every((m, i) => after[i]!.resolved === m.resolved && after[i]!.from === m.from);
  return ok ? next : null;
}

/** `toggleCheckbox` on a whole note text; `labelSet` is the vault's, the note's local labels are added. Throws `MetadataEditError` for a read-only note. */
export function toggleNoteCheckbox(
  text: string,
  index: number,
  at?: string | null,
  labelSet: LabelSet = [],
  doneAt?: string | null,
): string {
  return inNote(text, (b, set) => toggleCheckbox(b, index, at, set, doneAt), labelSet);
}

/** `resolveLabel` on a whole note text; `labelSet` is the vault's, the note's local labels are added. Throws `MetadataEditError` for a read-only note. */
export function resolveNoteLabel(
  text: string,
  labelSet: LabelSet,
  index: number,
  at?: string | null,
): string {
  return inNote(text, (b, set) => resolveLabel(b, set, index, at), labelSet);
}

/** `unresolveLabel` on a whole note text; `labelSet` is the vault's, the note's local labels are added. Throws `MetadataEditError` for a read-only note. */
export function unresolveNoteLabel(text: string, labelSet: LabelSet, index: number): string {
  return inNote(text, (b, set) => unresolveLabel(b, set, index), labelSet);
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
