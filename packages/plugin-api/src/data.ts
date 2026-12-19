// Data a plugin sees and the guarded item operations it may request (docs/PLUGINS.md section 6).

import { hasControlChars, isNoteDate, isNoteId, isPlainObject } from "./util";

/**
 * Identifies one item line: derived from the note id, the line index and a hash of the line text.
 * Opaque to plugins: compare for equality only, never parse. A changed line gets a new fingerprint,
 * so an op on an old one answers `stale`.
 */
export type Fingerprint = string;

export interface NoteSummary {
  id: string;
  title: string;
  /** Group path, `/`-separated; empty string for the top level. */
  group: string;
  topics: string[];
  /** Labels used in the note, without brackets. */
  labels: string[];
  start: string | null;
  due: string | null;
  color: string | null;
  shape: string | null;
  pinned: boolean;
  archived: boolean;
  /**
   * Frontmatter keys the format does not know, with string, boolean or number values (at most 64 keys; strings up to
   * 1024 characters), e.g. `status: doing`. Write them with `setNoteKeys`.
   */
  keys: Record<string, string | number | boolean>;
  /** Note revision; pass it back to `items.apply` as `noteRev`. */
  rev: string;
}

export interface ItemLabel {
  name: string;
  resolved: boolean;
}

export interface Item {
  fp: Fingerprint;
  noteId: string;
  /** 0-based line index at snapshot time (for display order; ops use `fp`). */
  line: number;
  /** `checkbox`: a task list item; `label`: a line with labels; `dated`: a line with date marks. */
  kind: "checkbox" | "label" | "dated";
  /** Line text without the list marker, checkbox, labels' brackets kept. */
  text: string;
  /** Checkbox state; absent for other kinds. */
  checked?: boolean;
  labels: ItemLabel[];
  start: string | null;
  due: string | null;
}

export interface NoteLink {
  from: string;
  to: string;
}

export interface SnapshotPage {
  /** Vault revision the whole snapshot was taken at (the same on every page). */
  rev: string;
  notes: NoteSummary[];
  items: Item[];
  links: NoteLink[];
  /**
   * API 1.2: groups that exist but hold no readable note, in them or below, sorted. Groups with notes are known
   * from `notes[].group`. The same list is on every page.
   */
  emptyGroups: string[];
  /** Pass to the next `notes.snapshot` call; null on the last page. */
  cursor: string | null;
}

/** One change-stream delta. Every changed note comes with all its items and outgoing links. */
export interface NotesDelta {
  rev: string;
  fromRev: string;
  /** API 1.2: the empty groups now (the whole list; a delta can carry only a change here). */
  emptyGroups: string[];
  notes: NoteSummary[];
  items: Item[];
  links: NoteLink[];
  /** Notes that left the readable set (deleted, trashed or purged). */
  removed: string[];
}

export type NoteKeyValue = string | number | boolean | null | string[];

export type ItemOp =
  | { op: "toggle"; fp: Fingerprint }
  | { op: "resolve"; fp: Fingerprint; label: string }
  | { op: "unresolve"; fp: Fingerprint; label: string }
  | { op: "replaceLabel"; fp: Fingerprint; from: string; to: string }
  /** `target` is an item or `"note"` (frontmatter); a missing date is kept, null clears it. */
  | { op: "setDates"; target: Fingerprint; start?: string | null; due?: string | null }
  /** Frontmatter keys; null removes the key. */
  | { op: "setNoteKeys"; keys: Record<string, NoteKeyValue> }
  /** Appends one line at the end of the note (e.g. `- [ ] text`). */
  | { op: "appendItem"; text: string };

export type ApplyStatus = "ok" | "stale" | "conflict" | "read-only" | "failed";

export type ApplyResult =
  { status: "ok"; rev: string } | { status: Exclude<ApplyStatus, "ok">; reason?: string };

export const MAX_OPS_PER_APPLY = 100;
export const MAX_ITEM_TEXT = 2000;

/** Frontmatter keys a plugin may set (format-known); any other key known to the format is refused. */
export const PLUGIN_NOTE_KEYS = ["topics", "color", "shape", "pinned", "archived", "start", "due"];
/** Format-known keys a plugin may never set. */
export const PROTECTED_NOTE_KEYS = [
  "id",
  "created",
  "updated",
  "title",
  "labels",
  "code",
  "source",
  "ai-chat",
  "postapad",
];
const NOTE_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const LABEL_RE = /^[^[\]\r\n]{1,100}$/;

function isFingerprint(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= 128 && !hasControlChars(v);
}

function isLabel(v: unknown): v is string {
  return typeof v === "string" && LABEL_RE.test(v) && v.trim() === v;
}

function checkNoteKeys(keys: unknown): string | null {
  if (!isPlainObject(keys)) return "keys must be an object";
  const entries = Object.entries(keys);
  if (entries.length === 0 || entries.length > 20) return "keys must have 1-20 entries";
  for (const [key, value] of entries) {
    if (!NOTE_KEY_RE.test(key)) return `key "${key}" is not a valid name`;
    if (PROTECTED_NOTE_KEYS.includes(key.toLowerCase())) return `key "${key}" is protected`;
    if (value === null) continue;
    switch (key) {
      case "topics":
        if (
          !Array.isArray(value) ||
          value.length > 50 ||
          !value.every((t) => typeof t === "string" && t.length <= 100 && !hasControlChars(t))
        ) {
          return "topics must be a list of at most 50 strings";
        }
        continue;
      case "pinned":
      case "archived":
        if (typeof value !== "boolean") return `${key} must be a boolean`;
        continue;
      case "start":
      case "due":
        if (!isNoteDate(value)) return `${key} must be a date or date-time`;
        continue;
      case "color":
      case "shape":
        if (typeof value !== "string" || !/^[a-z][a-z-]{0,31}$/.test(value)) {
          return `${key} must be a lower-case name`;
        }
        continue;
    }
    const scalar =
      (typeof value === "string" && value.length <= 1000 && !hasControlChars(value)) ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value));
    if (!scalar) return `key "${key}" must be a scalar (string, number, boolean) or null`;
  }
  return null;
}

/** Checks the shape of one op; returns an error message or null. Semantics are the host's job. */
export function checkItemOp(op: unknown): string | null {
  if (!isPlainObject(op)) return "op must be an object";
  const exact = (keys: string[]) =>
    Object.keys(op).every((k) => keys.includes(k)) ? null : `unexpected key in ${String(op.op)}`;
  switch (op.op) {
    case "toggle":
      return isFingerprint(op.fp) ? exact(["op", "fp"]) : "fp is invalid";
    case "resolve":
    case "unresolve":
      if (!isFingerprint(op.fp)) return "fp is invalid";
      if (!isLabel(op.label)) return "label is invalid";
      return exact(["op", "fp", "label"]);
    case "replaceLabel":
      if (!isFingerprint(op.fp)) return "fp is invalid";
      if (!isLabel(op.from) || !isLabel(op.to)) return "label is invalid";
      return exact(["op", "fp", "from", "to"]);
    case "setDates": {
      if (op.target !== "note" && !isFingerprint(op.target)) return "target is invalid";
      if (!("start" in op) && !("due" in op)) return "setDates needs start or due";
      for (const k of ["start", "due"] as const) {
        if (k in op && op[k] !== null && !isNoteDate(op[k])) return `${k} must be a date or null`;
      }
      return exact(["op", "target", "start", "due"]);
    }
    case "setNoteKeys":
      return checkNoteKeys(op.keys) ?? exact(["op", "keys"]);
    case "appendItem":
      if (
        typeof op.text !== "string" ||
        op.text.length === 0 ||
        op.text.length > MAX_ITEM_TEXT ||
        /[\r\n]/.test(op.text) ||
        hasControlChars(op.text.replace(/\t/g, " "))
      ) {
        return "text must be one line of 1-2000 characters";
      }
      return exact(["op", "text"]);
    default:
      return "unknown op";
  }
}

export function checkApplyParams(params: unknown): string | null {
  if (!isPlainObject(params)) return "params must be an object";
  if (!isNoteId(params.noteId)) return "noteId is invalid";
  if (
    typeof params.noteRev !== "string" ||
    params.noteRev.length === 0 ||
    params.noteRev.length > 128
  ) {
    return "noteRev is invalid";
  }
  if (
    !Array.isArray(params.ops) ||
    params.ops.length === 0 ||
    params.ops.length > MAX_OPS_PER_APPLY
  ) {
    return `ops must have 1-${MAX_OPS_PER_APPLY} entries`;
  }
  for (const op of params.ops) {
    const err = checkItemOp(op);
    if (err) return err;
  }
  return Object.keys(params).every((k) => ["noteId", "noteRev", "ops"].includes(k))
    ? null
    : "unexpected key";
}
