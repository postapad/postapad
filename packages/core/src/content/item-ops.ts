// Items and guarded item operations for plugins (docs/PLUGINS.md section 6). An item is a body line
// with a checkbox, a label or a date mark, named by an opaque fingerprint of its note, line index and
// line text. Operations address items by fingerprint and refuse to act when one no longer matches
// (`stale`), so a plugin never edits a line it has not seen. Every operation reuses the body and
// frontmatter edits of this package, so only the touched line or frontmatter key changes and a
// label is resolved by strikethrough, never removed.
// Twin: `crates/postapad-core/src/content/item_ops.rs`; shared corpus `fixtures/plugin-ops/`.
// Pure TypeScript: no DOM, Node or Electron APIs.
//
// Live co-editing seam: `applyItemOps` is a pure text transform. The app runs it inside its guarded
// write-back (flush, read with revision, apply, save with the expected revision, one retry). When a
// note is co-edited live, the same op list must be applied through the sync document instead; that
// adapter takes the op list and the note text the sync document holds, and can reuse
// `resolveItemLines` (fingerprint check) and `applyItemOps` on that text.

import { isCodeNote } from "../format/accessors";
import { NOTE_KEYS, isDateOrDateTime } from "../format/constants";
import {
  MetadataEditError,
  updateMetadata,
  updateUnknownKeys,
  type UnknownKeyValue,
} from "../format/edit";
import { parseNote, type ParsedNote } from "../format/parse";
import { resolvePlain } from "../format/yaml";
import { findCheckboxes } from "./checkboxes";
import { stripMarks } from "./date-marks";
import { findDatedLines, setLineDate } from "./dates";
import { renameLabelIn, resolveLabel, toggleCheckbox, unresolveLabel } from "./edit";
import { findLabelMatches, noteLabelSet, type LabelSet } from "./labels";
import { scanBody, type ScannedLine } from "./scan";
import { sha256, toHex, utf8Bytes } from "./sha256";

export type ItemKind = "checkbox" | "label" | "dated";

export interface ItemLabelState {
  readonly name: string;
  readonly resolved: boolean;
}

/** One item of a note, as a plugin snapshot lists it. */
export interface NoteItem {
  /** Opaque fingerprint: compare for equality only. */
  readonly fp: string;
  readonly noteId: string;
  /** 0-based line index in the note body (after the frontmatter). */
  readonly line: number;
  /** `checkbox` when the line is a task, else `label` when it has labels, else `dated`. */
  readonly kind: ItemKind;
  /** Inline text of the line (list, quote and task markers removed, stamps and date marks removed, labels' brackets kept). */
  readonly text: string;
  /** Checkbox state; only on `checkbox` items. */
  readonly checked?: boolean;
  readonly labels: readonly ItemLabelState[];
  /** Valid start and due of the line as written; null when absent or invalid. */
  readonly start: string | null;
  readonly due: string | null;
}

/** Frontmatter keys known to the format that `setNoteKeys` may set. */
export const PLUGIN_NOTE_KEYS: readonly string[] = [
  "topics",
  "color",
  "shape",
  "pinned",
  "archived",
  "start",
  "due",
];

export type ItemNoteKeyValue = string | number | boolean | null | readonly string[];

/** One guarded operation (the `ItemOp` of `@postapad/plugin-api`). */
export type ItemOp =
  | { readonly op: "toggle"; readonly fp: string }
  | { readonly op: "resolve"; readonly fp: string; readonly label: string }
  | { readonly op: "unresolve"; readonly fp: string; readonly label: string }
  | { readonly op: "replaceLabel"; readonly fp: string; readonly from: string; readonly to: string }
  | {
      readonly op: "setDates";
      readonly target: string;
      readonly start?: string | null;
      readonly due?: string | null;
    }
  | { readonly op: "setNoteKeys"; readonly keys: Readonly<Record<string, ItemNoteKeyValue>> }
  | { readonly op: "appendItem"; readonly text: string };

export interface ApplyItemOpsOptions {
  /** Id the note's fingerprints were made with (the snapshot's note id). */
  readonly noteId: string;
  /** The vault's label set; the note's own local labels are added. */
  readonly labelSet?: LabelSet;
  /** Resolve time to stamp when checking a box or resolving a label (FORMAT.md 6.4); none when absent. */
  readonly at?: string | null;
}

/**
 * Why a batch was refused. `stale`: `fingerprint` (an op's item no longer matches). `read-only`: the
 * note's read-only reason. `failed`: `code-note`, `not-a-checkbox`, `no-label`, `protected-key`,
 * `invalid-value`, `invalid-frontmatter`, `invalid-id`, `invalid-op`, `unsafe-edit`.
 */
export type ApplyItemOpsResult =
  | { readonly status: "ok"; readonly text: string }
  | {
      readonly status: "stale" | "read-only" | "failed";
      readonly reason: string;
      /** Index of the refused op; absent when the note as a whole is refused. */
      readonly op?: number;
    };

/** The fingerprint of body line `line` of note `noteId` with text `lineText` (without its line ending). */
export function itemFingerprint(noteId: string, line: number, lineText: string): string {
  return `${noteId}:${String(line)}:${toHex(sha256(utf8Bytes(lineText)).subarray(0, 8))}`;
}

const trimBlankEnd = (s: string): string => {
  let end = s.length;
  while (end > 0 && (s[end - 1] === " " || s[end - 1] === "\t")) end--;
  return s.slice(0, end);
};

/** Line of each offset in `lines` (sorted by start): index of the last line starting at or before it. */
function lineAt(lines: readonly ScannedLine[], offset: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid]!.start <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Items of a Markdown body; `labelSet` is the note's full label set. */
export function bodyItems(noteId: string, body: string, labelSet: LabelSet): NoteItem[] {
  const lines = scanBody(body);
  if (lines.length === 0) return [];
  const boxes = new Map(findCheckboxes(body).map((c) => [c.line, c]));
  const dated = new Map(findDatedLines(body).map((d) => [d.line, d]));
  const labels = new Map<number, ItemLabelState[]>();
  for (const m of findLabelMatches(body, labelSet)) {
    const line = lineAt(lines, m.from);
    const list = labels.get(line) ?? [];
    list.push({ name: m.name, resolved: m.resolved });
    labels.set(line, list);
  }
  const items: NoteItem[] = [];
  for (const l of lines) {
    const box = boxes.get(l.line);
    const ls = labels.get(l.line);
    const d = dated.get(l.line);
    if (!box && !ls && !d) continue;
    const base = {
      fp: itemFingerprint(noteId, l.line, l.text),
      noteId,
      line: l.line,
      kind: box ? "checkbox" : ls ? "label" : "dated",
      text: trimBlankEnd(stripMarks(l.text.slice(l.inlineFrom))),
    } as const;
    const rest = {
      labels: ls ?? [],
      start: d?.start?.valid ? d.start.time : null,
      due: d?.due?.valid ? d.due.time : null,
    };
    items.push(box ? { ...base, checked: box.checked, ...rest } : { ...base, ...rest });
  }
  return items;
}

/** Most keys `noteKeyValues` returns for one note, and the longest string value it keeps (in code points). */
export const NOTE_KEYS_MAX = 64;
export const NOTE_KEY_STRING_MAX = 1024;

/**
 * The frontmatter keys the format does not know, as plugins read them: scalar values only (string, boolean, or a
 * number that is a safe integer or finite); nulls, lists, maps, anchored values, over-long strings and keys past the
 * first `NOTE_KEYS_MAX` are left out. File order. Twin: `note_key_values` in `item_ops.rs`.
 */
export function noteKeyValues(
  note: ParsedNote,
): Readonly<Record<string, string | number | boolean>> {
  const unknown = new Set(note.metadata.unknownKeys);
  const out: [string, string | number | boolean][] = [];
  for (const e of note.entries) {
    if (out.length >= NOTE_KEYS_MAX) break;
    if (!unknown.has(e.key) || e.value.kind !== "scalar") continue;
    let value: string | number | boolean;
    if (e.value.style === "plain") {
      const r = resolvePlain(e.value.text);
      if (r.type === "null") continue;
      if (
        r.type === "int"
          ? !Number.isSafeInteger(r.value)
          : r.type === "float" && !Number.isFinite(r.value)
      )
        continue;
      value = r.value;
    } else {
      value = e.value.text;
    }
    if (typeof value === "string" && Array.from(value).length > NOTE_KEY_STRING_MAX) continue;
    out.push([e.key, value]);
  }
  // `fromEntries` defines properties, so a key such as `__proto__` stays an ordinary key.
  return Object.fromEntries(out);
}

/** Items of a whole note text (none for a code note). `labelSet` is the vault's; local labels are added. */
export function noteItems(noteId: string, text: string, labelSet: LabelSet = []): NoteItem[] {
  const note = parseNote(text);
  if (isCodeNote(note.metadata.known)) return [];
  return bodyItems(noteId, note.source.body, noteLabelSet(note.metadata.known, labelSet));
}

const opFingerprint = (op: ItemOp): string | null => {
  switch (op.op) {
    case "toggle":
    case "resolve":
    case "unresolve":
    case "replaceLabel":
      return op.fp;
    case "setDates":
      return op.target === "note" ? null : op.target;
    default:
      return null;
  }
};

/**
 * Body line of every op's fingerprint in `text` (null for ops without one), or the index of the first op
 * whose fingerprint matches no item (stale).
 */
export function resolveItemLines(
  text: string,
  ops: readonly ItemOp[],
  options: ApplyItemOpsOptions,
): { readonly lines: readonly (number | null)[] } | { readonly stale: number } {
  const lineOf = new Map(
    noteItems(options.noteId, text, options.labelSet).map((i) => [i.fp, i.line]),
  );
  const lines: (number | null)[] = [];
  for (let i = 0; i < ops.length; i++) {
    const fp = opFingerprint(ops[i]!);
    if (fp === null) {
      lines.push(null);
      continue;
    }
    const line = lineOf.get(fp);
    if (line === undefined) return { stale: i };
    lines.push(line);
  }
  return { lines };
}

class OpFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

const nfc = (s: string): string => s.normalize("NFC");

/** Replaces the body of `text` by `edit(body)`; the BOM and frontmatter are kept as they are. */
function editBody(text: string, edit: (body: string) => string): string {
  const body = parseNote(text).source.body;
  const next = edit(body);
  return next === body ? text : text.slice(0, text.length - body.length) + next;
}

/** Offsets `[from, to)` of body line `line`. */
function lineRange(body: string, line: number): [number, number] {
  const l = scanBody(body)[line];
  if (!l) throw new OpFailure("unsafe-edit");
  return [l.start, l.start + l.text.length];
}

/** The note's labels named `label` (after NFC) on body line `line`, with their index among all labels. */
function labelsOnLine(body: string, set: LabelSet, line: number, label: string) {
  const [from, to] = lineRange(body, line);
  return findLabelMatches(body, set)
    .map((m, index) => ({ m, index }))
    .filter(({ m }) => m.from >= from && m.from < to && nfc(m.name) === nfc(label));
}

function setLineDates(
  text: string,
  line: number,
  op: Extract<ItemOp, { op: "setDates" }>,
  set: LabelSet,
): string {
  let out = text;
  // Due first, so that a new start goes right before the line's (new) due mark.
  for (const kind of ["due", "start"] as const) {
    if (!(kind in op)) continue;
    const value = op[kind] ?? null;
    if (value !== null && !isDateOrDateTime(value)) throw new OpFailure("invalid-value");
    out = editBody(out, (body) => setLineDate(body, line, kind, value, set));
    const body = parseNote(out).source.body;
    const d = findDatedLines(body).find((x) => x.line === line);
    const got = (kind === "due" ? d?.due?.time : d?.start?.time) ?? null;
    if (got !== value) throw new OpFailure("unsafe-edit");
  }
  return out;
}

function setNoteKeys(text: string, keys: Readonly<Record<string, ItemNoteKeyValue>>): string {
  const entries = Object.entries(keys).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  // Protection first, so that the reason does not depend on which keys come first.
  for (const [key] of entries) {
    const lower = key.toLowerCase();
    if (PLUGIN_NOTE_KEYS.includes(key)) continue;
    if ((NOTE_KEYS as readonly string[]).includes(lower) || lower === "ai-chat") {
      throw new OpFailure("protected-key");
    }
  }
  const known: Record<string, unknown> = {};
  const unknown: Record<string, UnknownKeyValue | null> = {};
  let hasKnown = false;
  let hasUnknown = false;
  for (const [key, value] of entries) {
    if (PLUGIN_NOTE_KEYS.includes(key)) {
      if ((key === "start" || key === "due") && value !== null) {
        if (typeof value !== "string" || !isDateOrDateTime(value)) {
          throw new OpFailure("invalid-value");
        }
      }
      known[key] = value;
      hasKnown = true;
    } else {
      if (Array.isArray(value)) throw new OpFailure("invalid-value");
      unknown[key] = value as UnknownKeyValue | null;
      hasUnknown = true;
    }
  }
  let out = text;
  if (hasKnown) out = updateMetadata(out, known);
  if (hasUnknown) out = updateUnknownKeys(out, unknown);
  return out;
}

/** Kind and task marker of every line, to check that appending a line changes no earlier line. */
const lineShapes = (body: string): string[] =>
  scanBody(body).map((l) => `${l.kind}:${String(l.taskFrom)}:${String(l.inlineFrom)}`);

function appendItem(text: string, item: string, noteId: string, set: LabelSet): string {
  if (item.length === 0 || /[\r\n]/.test(item)) throw new OpFailure("invalid-value");
  const note = parseNote(text);
  const endsWithEol = text.endsWith("\n") || text.endsWith("\r");
  const next =
    text === ""
      ? item
      : endsWithEol
        ? text + item + note.lineEnding
        : text + note.lineEnding + item;
  const after = parseNote(next);
  if (JSON.stringify(after.metadata) !== JSON.stringify(note.metadata)) {
    throw new OpFailure("unsafe-edit");
  }
  const oldBody = note.source.body;
  const newBody = after.source.body;
  const oldShapes = lineShapes(oldBody);
  const newShapes = lineShapes(newBody);
  const scanned = scanBody(newBody);
  const lastKind = scanned[scanned.length - 1]?.kind;
  const oldItems = JSON.stringify(bodyItems(noteId, oldBody, set));
  const keptItems = JSON.stringify(
    bodyItems(noteId, newBody, set).filter((i) => i.line < oldShapes.length),
  );
  const ok =
    newShapes.length === oldShapes.length + 1 &&
    oldShapes.every((s, i) => newShapes[i] === s) &&
    lastKind !== "fence" &&
    lastKind !== "indented-code" &&
    oldItems === keptItems;
  if (!ok) throw new OpFailure("unsafe-edit");
  return next;
}

function applyOne(
  text: string,
  op: ItemOp,
  line: number | null,
  set: LabelSet,
  options: ApplyItemOpsOptions,
): string {
  const at = options.at ?? null;
  switch (op.op) {
    case "toggle":
      return editBody(text, (body) => {
        const index = findCheckboxes(body).findIndex((c) => c.line === line);
        if (index < 0) throw new OpFailure("not-a-checkbox");
        const next = toggleCheckbox(body, index, at, set);
        if (next === body) throw new OpFailure("unsafe-edit");
        return next;
      });
    case "resolve":
      return editBody(text, (body) => {
        const found = labelsOnLine(body, set, line!, op.label);
        if (found.length === 0) throw new OpFailure("no-label");
        const open = found.find(({ m }) => !m.resolved);
        if (!open) return body;
        const next = resolveLabel(body, set, open.index, at);
        if (next === body) throw new OpFailure("unsafe-edit");
        return next;
      });
    case "unresolve":
      return editBody(text, (body) => {
        const found = labelsOnLine(body, set, line!, op.label);
        if (found.length === 0) throw new OpFailure("no-label");
        const done = found.find(({ m }) => m.resolved);
        if (!done) return body;
        const next = unresolveLabel(body, set, done.index);
        if (next === body) throw new OpFailure("unsafe-edit");
        return next;
      });
    case "replaceLabel":
      return editBody(text, (body) => {
        if (labelsOnLine(body, set, line!, op.from).length === 0) throw new OpFailure("no-label");
        if (nfc(op.from) === nfc(op.to)) return body;
        const [from, to] = lineRange(body, line!);
        const r = renameLabelIn(body, op.from, op.to, from, to);
        if (r.count === 0) throw new OpFailure("unsafe-edit");
        return r.text;
      });
    case "setDates": {
      if (op.target === "note") {
        const patch: Record<string, string | null> = {};
        for (const kind of ["start", "due"] as const) {
          if (!(kind in op)) continue;
          const value = op[kind] ?? null;
          if (value !== null && !isDateOrDateTime(value)) throw new OpFailure("invalid-value");
          patch[kind] = value;
        }
        return updateMetadata(text, patch);
      }
      return setLineDates(text, line!, op, set);
    }
    case "setNoteKeys":
      return setNoteKeys(text, op.keys);
    case "appendItem":
      return appendItem(text, op.text, options.noteId, set);
    default:
      throw new OpFailure("invalid-op");
  }
}

/**
 * Applies `ops` to a whole note text, all or nothing (docs/PLUGINS.md 6.2). Every fingerprint is
 * checked against `text` before anything is done; the ops then run in order, each on the result of
 * the one before, addressing the lines the fingerprints named (ops never move body lines:
 * frontmatter edits keep the body, `appendItem` adds a line at the end). Ops that have nothing to
 * do (resolving a resolved label, setting a date to its value) succeed without a change.
 */
export function applyItemOps(
  text: string,
  ops: readonly ItemOp[],
  options: ApplyItemOpsOptions,
): ApplyItemOpsResult {
  const note = parseNote(text);
  if (note.readOnly !== null) return { status: "read-only", reason: note.readOnly };
  const code = isCodeNote(note.metadata.known);
  const set = noteLabelSet(note.metadata.known, options.labelSet ?? []);
  const resolved = resolveItemLines(text, ops, options);
  if ("stale" in resolved) return { status: "stale", reason: "fingerprint", op: resolved.stale };
  let out = text;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    try {
      if (code && op.op === "appendItem") throw new OpFailure("code-note");
      out = applyOne(out, op, resolved.lines[i]!, set, options);
    } catch (e) {
      if (e instanceof OpFailure) return { status: "failed", reason: e.reason, op: i };
      if (e instanceof MetadataEditError) {
        const r = e.reason;
        if (r === "invalid-utf8" || r === "unsupported-version") {
          return { status: "read-only", reason: r, op: i };
        }
        return { status: "failed", reason: r === "id-change" ? "invalid-id" : r, op: i };
      }
      throw e;
    }
  }
  return { status: "ok", text: out };
}
