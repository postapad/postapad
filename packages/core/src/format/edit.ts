// In-place, line-level frontmatter edits (FORMAT.md §3.4, §4). Existing frontmatter
// is never regenerated: a change rewrites only the lines of the key it is about.
// Output never depends on the UI language. Pure TypeScript: no DOM, Node or
// Electron APIs.

import {
  DEFAULT_LINE_ENDING,
  DEFAULT_NOTE_COLOR,
  DEFAULT_NOTE_SHAPE,
  FORMAT_VERSION,
  FRONTMATTER_DELIMITER,
  NOTE_KEYS,
  isDateOrDateTime,
  isDateTime,
} from "./constants";
import { normalizeTopics, parseNote, type FrontmatterEntry, type ParsedNote } from "./parse";
import type { DateTimeString, KnownMetadata, NoteKey, ReadOnlyReason, Ulid } from "./types";
import { isUlid, sameUlid } from "./ulid";
import { formatYamlString, resolveScalar, trailingCommentStart } from "./yaml";

/** Keys to set; `null` (or a default value, see `formatMetadataValue`) removes the key. */
export type MetadataPatch = { readonly [K in NoteKey]?: KnownMetadata[K] | null };

export type MetadataEditErrorReason =
  /** The file must never be rewritten (§7). */
  | ReadOnlyReason
  /** The YAML is invalid; no key may be added until the user fixes it (§3.2). */
  | "invalid-frontmatter"
  /** The `id` value is invalid; nothing may change without confirmation (§4). */
  | "invalid-id"
  /** The patch would change or remove an existing id without `allowIdChange`. */
  | "id-change"
  /** A patch value has the wrong type or format. */
  | "invalid-value"
  /**
   * Safety net: the in-place edit would not read back as intended (for example a
   * hand-written layout this reader does not model). Nothing is written.
   */
  | "unsafe-edit";

export class MetadataEditError extends Error {
  constructor(
    readonly reason: MetadataEditErrorReason,
    message: string,
  ) {
    super(message);
    this.name = "MetadataEditError";
  }
}

export interface MetadataEditOptions {
  /**
   * The user confirmed giving this note a new id (invalid id or duplicate id, §4).
   * Without it, an existing `id` line is never changed or removed, and nothing is
   * changed in a note whose `id` value is invalid.
   */
  readonly allowIdChange?: boolean;
}

function bad(key: string, message: string): never {
  throw new MetadataEditError("invalid-value", `${key}: ${message}`);
}

/**
 * The YAML text written after `key: ` for a value, or `null` when the key is to be
 * removed: `null`, empty topics or labels, default color/shape, `code: false`,
 * `pinned: false`, `archived: false`, `overview: false` (§3.3). Throws `MetadataEditError`
 * (`invalid-value`) for a value of the wrong type.
 */
export function formatMetadataValue<K extends NoteKey>(
  key: K,
  value: KnownMetadata[K] | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  const v: unknown = value;
  switch (key) {
    case "id":
    case "ai-chat":
      if (!isUlid(v)) bad(key, "not a ULID");
      return v;
    case "created":
    case "updated":
      if (!isDateTime(v)) bad(key, "not an RFC 3339 date-time");
      return v;
    case "start":
    case "due":
      if (!isDateOrDateTime(v)) bad(key, "not a date or an RFC 3339 date-time");
      return v;
    case "title":
    case "source":
      if (typeof v !== "string") bad(key, "not a string");
      return formatYamlString(v);
    case "color":
    case "shape":
      if (typeof v !== "string" || v === "") bad(key, "not a name");
      if (v === (key === "color" ? DEFAULT_NOTE_COLOR : DEFAULT_NOTE_SHAPE)) return null;
      return formatYamlString(v);
    case "topics": {
      if (!Array.isArray(v) || !v.every((t) => typeof t === "string"))
        bad(key, "not a string list");
      const topics = normalizeTopics(v);
      if (topics.length === 0) return null;
      return `[${topics.map((t) => formatYamlString(t, true)).join(", ")}]`;
    }
    case "labels": {
      if (!Array.isArray(v) || !v.every((t) => typeof t === "string"))
        bad(key, "not a string list");
      if (v.length === 0) return null;
      return `[${v.map((t: string) => formatYamlString(t, true)).join(", ")}]`;
    }
    case "code":
      if (v === false) return null;
      if (v === true) return "true";
      if (typeof v !== "string" || v === "") bad(key, "not a boolean or language id");
      return formatYamlString(v);
    case "pinned":
    case "archived":
    case "overview":
      if (typeof v !== "boolean") bad(key, "not a boolean");
      return v ? "true" : null;
    case "postapad":
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) {
        bad(key, "not a positive integer");
      }
      return String(v);
  }
  return bad(key, "unknown key");
}

function patchKeys(patch: MetadataPatch): NoteKey[] {
  return NOTE_KEYS.filter(
    (k) => Object.prototype.hasOwnProperty.call(patch, k) && patch[k] !== undefined,
  );
}

function checkEditable(note: ParsedNote, patch: MetadataPatch, options: MetadataEditOptions): void {
  if (note.readOnly) throw new MetadataEditError(note.readOnly, "note is read-only");
  if (note.metadata.state === "invalid") {
    throw new MetadataEditError("invalid-frontmatter", "frontmatter is not a valid YAML mapping");
  }
  const idEntry = note.entries.find((e) => e.key === "id");
  if (idEntry && note.id === null && !options.allowIdChange) {
    throw new MetadataEditError("invalid-id", "id value is invalid");
  }
  if (idEntry && "id" in patch && patch.id !== undefined && !options.allowIdChange) {
    const same = note.id !== null && typeof patch.id === "string" && sameUlid(note.id, patch.id);
    if (!same) throw new MetadataEditError("id-change", "id never changes without confirmation");
  }
  const current = note.metadata.known.postapad;
  if (typeof patch.postapad === "number" && current !== undefined && patch.postapad < current) {
    bad("postapad", "a format version is never lowered");
  }
}

/**
 * Applies `patch` to the frontmatter of `text` and returns the new text (§3.4):
 * - an existing key: only its lines are replaced (a trailing `# comment` on a
 *   single-line value is kept) or removed;
 * - a new key: one line inserted after the closest preceding present key in
 *   canonical order, else as the first YAML line, ending with the file's first
 *   line ending;
 * - no frontmatter: a block in canonical order is inserted at the top (after a BOM).
 * Everything else (body, unknown keys, comments, quoting, order) stays byte-exact.
 * Throws `MetadataEditError` when the note may not be edited or a value is bad.
 */
export function updateMetadata(
  text: string,
  patch: MetadataPatch,
  options: MetadataEditOptions = {},
): string {
  const note = parseNote(text);
  checkEditable(note, patch, options);
  const keys = patchKeys(patch);
  const formatted = new Map<NoteKey, string | null>();
  for (const k of keys) formatted.set(k, formatMetadataValue(k, patch[k]));

  if (note.metadata.state === "none") {
    const lines = keys.filter((k) => formatted.get(k) !== null);
    if (lines.length === 0) return text;
    const eol = note.lineEnding;
    const block =
      FRONTMATTER_DELIMITER +
      eol +
      lines.map((k) => `${k}: ${formatted.get(k)}${eol}`).join("") +
      FRONTMATTER_DELIMITER +
      eol;
    return note.source.bom + block + note.source.body;
  }

  let out = text;
  for (const key of keys) {
    const cur = parseNote(out);
    const value = formatted.get(key) ?? null;
    const entry = cur.entries.find((e) => e.key === key);
    if (entry) {
      if (value === null) {
        out = out.slice(0, entry.from) + out.slice(entry.to);
        continue;
      }
      out = out.slice(0, entry.from) + replacedLine(out, entry, value) + out.slice(entry.to);
      continue;
    }
    if (value === null) continue;
    let at = cur.source.bom.length + (cur.source.frontmatter?.open.length ?? 0);
    for (let i = NOTE_KEYS.indexOf(key) - 1; i >= 0; i--) {
      const prev = cur.entries.find((e) => e.key === NOTE_KEYS[i]);
      if (prev) {
        at = prev.to;
        break;
      }
    }
    out = out.slice(0, at) + `${key}: ${value}${cur.lineEnding}` + out.slice(at);
  }
  verifyEdit(note, parseNote(out), keys, formatted);
  return out;
}

/**
 * The new line(s) for an existing key (§3.4). For a single-line value only the
 * value text changes: the key as written, `:`, the separating whitespace, the
 * whitespace before a trailing comment, the comment and the line ending are kept.
 * An empty old value gets one space before the new value. A multi-line value is
 * replaced by one line; it keeps the key line up to `:` and its last line ending.
 */
function replacedLine(text: string, entry: FrontmatterEntry, value: string): string {
  let lineEnd = entry.from;
  while (lineEnd < entry.to && text[lineEnd] !== "\n" && text[lineEnd] !== "\r") lineEnd++;
  // The key line up to and including `:` (`rest` is the text after it).
  const head = text.slice(entry.from, lineEnd - entry.rest.length);
  if (entry.lineCount !== 1) return `${head} ${value}${entry.eol}`;
  const rest = entry.rest;
  const at = trailingCommentStart(rest);
  const valuePart = at >= 0 ? rest.slice(0, at) : rest;
  let start = 0;
  while (start < valuePart.length && isSpaceOrTab(valuePart[start])) start++;
  if (start === valuePart.length) return `${head} ${value}${rest}${entry.eol}`;
  let end = valuePart.length;
  while (end > start && isSpaceOrTab(valuePart[end - 1])) end--;
  return `${head}${rest.slice(0, start)}${value}${rest.slice(end)}${entry.eol}`;
}

const KNOWN_KEYS = new Set<string>(NOTE_KEYS);

function isSpaceOrTab(c: string | undefined): boolean {
  return c === " " || c === "\t";
}

/**
 * Safety net: throws `unsafe-edit` unless the edited text reads back with exactly
 * the patch applied: same BOM and body, every patched key with the value it reads
 * as on its own, every other key with its old value, the same unknown keys.
 */
function verifyEdit(
  before: ParsedNote,
  after: ParsedNote,
  keys: readonly NoteKey[],
  formatted: ReadonlyMap<NoteKey, string | null>,
): void {
  const unsafe = (why: string): never => {
    throw new MetadataEditError("unsafe-edit", `edit cannot be done in place: ${why}`);
  };
  if (after.metadata.state !== "valid") unsafe("frontmatter would become invalid");
  if (after.source.bom !== before.source.bom || after.source.body !== before.source.body) {
    unsafe("body would change");
  }
  const known = (n: ParsedNote, k: NoteKey): string | undefined => {
    const v = n.metadata.known[k];
    return v === undefined ? undefined : JSON.stringify(v);
  };
  for (const k of keys) {
    const v = formatted.get(k) ?? null;
    const present = after.entries.some((e) => e.key === k);
    if (present !== (v !== null)) unsafe(`${k} would not read back`);
    if (v === null) continue;
    const alone = parseNote(`---\n${k}: ${v}\n---\n`);
    if (known(after, k) === undefined || known(after, k) !== known(alone, k)) {
      unsafe(`${k} would not read back`);
    }
  }
  for (const k of NOTE_KEYS) {
    if (keys.includes(k)) continue;
    if (
      known(after, k) !== known(before, k) ||
      after.metadata.invalidKeys.includes(k) !== before.metadata.invalidKeys.includes(k)
    ) {
      unsafe(`${k} would change`);
    }
  }
  // Unknown keys: the same keys in the same order with the same parsed values.
  const unknown = (n: ParsedNote) =>
    JSON.stringify(
      n.entries.filter((e) => !KNOWN_KEYS.has(e.key)).map((e) => [e.key, e.value, e.trailingBlank]),
    );
  if (unknown(after) !== unknown(before)) unsafe("unknown keys would change");
}

/** Sets one key (`null` / default removes it). See `updateMetadata`. */
export function setMetadataValue<K extends NoteKey>(
  text: string,
  key: K,
  value: KnownMetadata[K] | null,
  options?: MetadataEditOptions,
): string {
  return updateMetadata(text, { [key]: value }, options);
}

/** Removes one key's lines, if present. See `updateMetadata`. */
export function removeMetadataKey(
  text: string,
  key: NoteKey,
  options?: MetadataEditOptions,
): string {
  return updateMetadata(text, { [key]: null }, options);
}

/** A value of a frontmatter key unknown to the format, as `updateUnknownKeys` writes it. */
export type UnknownKeyValue = string | number | boolean;

/** Names `updateUnknownKeys` may write: plain YAML keys that never need quoting. */
const UNKNOWN_KEY_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/**
 * The YAML text of an unknown key's scalar value. Numbers are written only where every
 * implementation prints them the same way (no exponent): safe integers, and other finite numbers
 * with a magnitude from 1e-6 up to (not including) 1e15. Throws `invalid-value` otherwise.
 */
function formatUnknownValue(key: string, value: UnknownKeyValue): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return formatYamlString(value);
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Number.isSafeInteger(value)) return String(value === 0 ? 0 : value);
    const abs = Math.abs(value);
    if (abs >= 1e-6 && abs < 1e15) return String(value);
  }
  throw new MetadataEditError("invalid-value", `${key}: not a writable scalar`);
}

/** True when an entry value reads back as `want` (a string, number or boolean scalar). */
function readsAs(entry: FrontmatterEntry, want: UnknownKeyValue): boolean {
  const v = resolveScalar(entry.value);
  if (v === null) return false;
  if (typeof want === "string") return v.type === "str" && v.value === want;
  if (typeof want === "boolean") return v.type === "bool" && v.value === want;
  return (v.type === "int" || v.type === "float") && v.value === want;
}

/**
 * Sets (or with `null` removes) frontmatter keys the format does not know, as scalars (FORMAT.md
 * 3.4), in ascending key order: an existing key's lines are replaced in place (a trailing `# comment` on a single-line
 * value is kept) or removed; a new key is appended as the last YAML line, ending with the file's
 * first line ending; with no frontmatter, a block is inserted at the top (after a BOM). Known keys,
 * names that are not plain keys (`UNKNOWN_KEY_NAME`) and unwritable values throw `invalid-value`.
 * Everything else stays byte-exact; an edit that would not read back throws `unsafe-edit`.
 */
export function updateUnknownKeys(
  text: string,
  patch: Readonly<Record<string, UnknownKeyValue | null>>,
): string {
  const note = parseNote(text);
  checkEditable(note, {}, {});
  const formatted = new Map<string, string | null>();
  const entries = Object.entries(patch).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [key, value] of entries) {
    if (KNOWN_KEYS.has(key) || !UNKNOWN_KEY_NAME.test(key)) {
      throw new MetadataEditError("invalid-value", `${key}: not an unknown key name`);
    }
    formatted.set(key, value === null ? null : formatUnknownValue(key, value));
  }
  let out = text;
  if (note.metadata.state === "none") {
    const lines = [...formatted].filter((e): e is [string, string] => e[1] !== null);
    if (lines.length === 0) return text;
    const eol = note.lineEnding;
    out =
      note.source.bom +
      FRONTMATTER_DELIMITER +
      eol +
      lines.map(([k, v]) => `${k}: ${v}${eol}`).join("") +
      FRONTMATTER_DELIMITER +
      eol +
      note.source.body;
  } else {
    for (const [key, value] of formatted) {
      const cur = parseNote(out);
      const entry = cur.entries.find((e) => e.key === key);
      if (entry) {
        const next = value === null ? "" : replacedLine(out, entry, value);
        out = out.slice(0, entry.from) + next + out.slice(entry.to);
      } else if (value !== null) {
        const fm = cur.source.frontmatter;
        const at = cur.source.bom.length + (fm ? fm.open.length + fm.yaml.length : 0);
        out = out.slice(0, at) + `${key}: ${value}${cur.lineEnding}` + out.slice(at);
      }
    }
  }
  verifyUnknownEdit(note, parseNote(out), patch);
  return out;
}

/**
 * Safety net of `updateUnknownKeys`: same BOM, body and known metadata; every patched key present
 * iff set, reading back as its value; every other unknown key the same, in the same order.
 */
function verifyUnknownEdit(
  before: ParsedNote,
  after: ParsedNote,
  patch: Readonly<Record<string, UnknownKeyValue | null>>,
): void {
  const unsafe = (why: string): never => {
    throw new MetadataEditError("unsafe-edit", `edit cannot be done in place: ${why}`);
  };
  if (after.metadata.state !== "valid") unsafe("frontmatter would become invalid");
  if (after.source.bom !== before.source.bom || after.source.body !== before.source.body) {
    unsafe("body would change");
  }
  const known = (n: ParsedNote) =>
    JSON.stringify([
      n.metadata.known,
      n.metadata.invalidKeys,
      n.entries.filter((e) => KNOWN_KEYS.has(e.key)).map((e) => e.key),
    ]);
  if (known(after) !== known(before)) unsafe("known keys would change");
  for (const [key, value] of Object.entries(patch)) {
    const entries = after.entries.filter((e) => e.key === key);
    if (value === null) {
      if (entries.length !== 0) unsafe(`${key} would not be removed`);
    } else if (entries.length !== 1 || !readsAs(entries[0]!, value)) {
      unsafe(`${key} would not read back`);
    }
  }
  const others = (n: ParsedNote) =>
    JSON.stringify(
      n.entries
        .filter(
          (e) => !KNOWN_KEYS.has(e.key) && !Object.prototype.hasOwnProperty.call(patch, e.key),
        )
        .map((e) => [e.key, e.value, e.trailingBlank]),
    );
  if (others(after) !== others(before)) unsafe("other unknown keys would change");
}

export interface AdoptionInfo {
  readonly id: Ulid;
  /** File last-modified time if known, else the adoption time (§4). */
  readonly created: DateTimeString;
  readonly updated: DateTimeString;
}

/**
 * First edit of an unadopted note (§4): adds `id`, and `created`, `updated`,
 * `postapad` when those keys are missing; existing keys are kept. Returns the text
 * unchanged when the note already has a valid id. Throws like `updateMetadata`
 * (notably for invalid frontmatter or an invalid id).
 */
export function adoptNote(text: string, info: AdoptionInfo): string {
  const note = parseNote(text);
  if (note.id !== null) return text;
  const has = (k: NoteKey): boolean => note.entries.some((e) => e.key === k);
  const patch: { -readonly [K in NoteKey]?: KnownMetadata[K] } = { id: info.id };
  if (!has("created")) patch.created = info.created;
  if (!has("updated")) patch.updated = info.updated;
  if (!has("postapad")) patch.postapad = FORMAT_VERSION;
  return updateMetadata(text, patch);
}

export interface NewNoteMetadata extends KnownMetadata {
  readonly id: Ulid;
  readonly created: DateTimeString;
  readonly updated: DateTimeString;
}

/**
 * Text of a new note file (§3.4): frontmatter in canonical order with only the keys
 * that have a (non-default) value, `postapad` defaulting to the current version,
 * LF line endings in the frontmatter, the body directly after the closing line and
 * written verbatim: no final newline is added (§2.2).
 */
export function createNoteText(metadata: NewNoteMetadata, body = ""): string {
  const patch: MetadataPatch = { postapad: FORMAT_VERSION, ...metadata };
  const lines: string[] = [];
  for (const k of patchKeys(patch)) {
    const v = formatMetadataValue(k, patch[k]);
    if (v !== null) lines.push(`${k}: ${v}${DEFAULT_LINE_ENDING}`);
  }
  return (
    FRONTMATTER_DELIMITER +
    DEFAULT_LINE_ENDING +
    lines.join("") +
    FRONTMATTER_DELIMITER +
    DEFAULT_LINE_ENDING +
    body
  );
}
