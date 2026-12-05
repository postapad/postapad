// File names (FORMAT.md §5.3): sanitizing, the 100-byte cut, naming strategies and
// collision keys/suffixes. Pure TypeScript: no DOM, Node or Electron APIs
// (`Intl.Segmenter` is a language built-in).

import type { ParsedNote } from "./parse";
import type { FilenameStrategy } from "./types";
import { displayTitle } from "../content/title";
import {
  DATE_TIME_PATTERN,
  FILENAME_MAX_STEM_BYTES,
  ID8_LENGTH,
  NOTE_EXTENSION,
  RESERVED_NAME_SUFFIX,
  TITLE_ID_SEPARATOR,
  UNTITLED,
  WINDOWS_RESERVED_NAMES,
  collisionSuffix,
} from "./constants";
import { utf8Length } from "./utf8";

const RESERVED = new Set<string>(WINDOWS_RESERVED_NAMES);

// The 25 Unicode White_Space characters (FORMAT.md Terms).
const WHITESPACE_RUN = new RegExp(
  // eslint-disable-next-line no-control-regex -- tab to carriage return are whitespace
  "[\t-\r \u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+",
  "gu",
);
// Forbidden characters plus the control characters that are not whitespace (§5.3 step 3).
// eslint-disable-next-line no-control-regex -- control characters are forbidden in file names on purpose
const FORBIDDEN_RUN = /[<>:"/\\|?*\u0000-\u0008\u000E-\u001F\u007F-\u0084\u0086-\u009F]+/gu;

/** Removes leading and trailing spaces and dots (linear time). */
function trimSpacesDots(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && (s[a] === " " || s[a] === ".")) a++;
  while (b > a && (s[b - 1] === " " || s[b - 1] === ".")) b--;
  return s.slice(a, b);
}

/**
 * The longest prefix of `text` that is at most `maxBytes` UTF-8 bytes and consists of
 * whole extended grapheme clusters. When even the first cluster is longer, the longest
 * prefix of whole code points that fits (§5.3 step 5). Does not trim.
 */
export function cutToBytes(text: string, maxBytes: number = FILENAME_MAX_STEM_BYTES): string {
  if (utf8Length(text) <= maxBytes) return text;
  const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
  let bytes = 0;
  let end = 0;
  for (const { segment } of segmenter.segment(text)) {
    bytes += utf8Length(segment);
    if (bytes > maxBytes) break;
    end += segment.length;
  }
  if (end > 0) return text.slice(0, end);
  bytes = 0;
  for (const ch of text) {
    bytes += utf8Length(ch);
    if (bytes > maxBytes) break;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** Turns a title into a file name stem, exactly as FORMAT.md §5.3 "Sanitizing" (steps 1-7). */
export function sanitizeTitle(title: string): string {
  let s = title.normalize("NFC");
  s = s.replace(WHITESPACE_RUN, " ").replace(FORBIDDEN_RUN, "-");
  s = trimSpacesDots(s);
  s = trimSpacesDots(cutToBytes(s));
  const dot = s.indexOf(".");
  const head = dot === -1 ? s : s.slice(0, dot);
  if (RESERVED.has(head.toUpperCase())) {
    s = head + RESERVED_NAME_SUFFIX + (dot === -1 ? "" : s.slice(dot));
  }
  return s === "" ? UNTITLED : s;
}

/** The last 8 characters of an id (the random part of a ULID). */
export function id8(id: string): string {
  return id.slice(-ID8_LENGTH);
}

/**
 * `YYYY-MM-DD` of a `created` value in its own written offset, or `null` when the value
 * is not a valid date-time (§3.3).
 */
export function createdDate(created: string | null | undefined): string | null {
  if (typeof created !== "string" || !DATE_TIME_PATTERN.test(created)) return null;
  const y = Number(created.slice(0, 4));
  const m = Number(created.slice(5, 7));
  const d = Number(created.slice(8, 10));
  const hh = Number(created.slice(11, 13));
  const mm = Number(created.slice(14, 16));
  const ss = Number(created.slice(17, 19));
  const daysInMonth = new Date(Date.UTC(2000 + (y % 400), m, 0)).getUTCDate(); // same leap rule
  if (m < 1 || m > 12 || d < 1 || d > daysInMonth || hh > 23 || mm > 59 || ss > 60) return null;
  return created.slice(0, 10);
}

function localDate(modified: Date | number): string | null {
  const t = typeof modified === "number" ? new Date(modified) : modified;
  if (Number.isNaN(t.getTime())) return null;
  const p = (n: number, w: number): string => String(n).padStart(w, "0");
  return `${p(t.getFullYear(), 4)}-${p(t.getMonth() + 1, 2)}-${p(t.getDate(), 2)}`;
}

/** What a file name is derived from. */
export interface FileNameSource {
  /** Display title (§3.5); sanitized here. Not used by the `id` strategy. */
  readonly title: string;
  readonly id: string;
  /** `created` as written in the file; may be missing or invalid. */
  readonly created?: string | null;
  /** The file's last-modified time, used for `date-title` when `created` is invalid. */
  readonly modified?: Date | number | null;
}

/**
 * The file name (with `.md`, before any collision suffix) for a strategy (§5.3).
 * `date-title` without a valid `created` uses `modified` in local time; with neither,
 * the date part is left out (the spec names no further fallback).
 */
export function fileNameFor(source: FileNameSource, strategy: FilenameStrategy): string {
  const ext = NOTE_EXTENSION;
  switch (strategy) {
    case "id":
      return source.id + ext;
    case "title-id":
      return sanitizeTitle(source.title) + TITLE_ID_SEPARATOR + id8(source.id) + ext;
    case "date-title": {
      const date =
        createdDate(source.created) ??
        (source.modified == null ? null : localDate(source.modified));
      const stem = sanitizeTitle(source.title);
      return (date === null ? stem : `${date} ${stem}`) + ext;
    }
    case "title":
      return sanitizeTitle(source.title) + ext;
  }
}

/** `fileNameFor` for a parsed note: display title, `id` and `created` come from its frontmatter. */
export function fileNameForNote(
  note: ParsedNote,
  strategy: FilenameStrategy,
  modified?: Date | number | null,
): string {
  const known = note.metadata.known;
  return fileNameFor(
    { title: displayTitle(note), id: known.id ?? note.id ?? "", created: known.created, modified },
    strategy,
  );
}

/**
 * Key for comparing names: NFC, then case folding (upper case, then lower case,
 * locale-independent), then NFC again (§5.3 Collisions). Two names collide when their keys
 * are equal. The single implementation for file, folder and attachment names.
 */
export function collisionKey(name: string): string {
  return name.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

/**
 * Resolves a collision in one folder: `name` when no name in `existing` has its key,
 * else the lowest ` (2)`, ` (3)`, ... suffix (before the extension) that is free.
 * `own` is the note's own current file, which does not count (§5.3).
 */
export function resolveCollision(
  name: string,
  existing: Iterable<string>,
  own?: string | null,
): string {
  const taken = new Set<string>();
  const ownKey = own == null ? null : collisionKey(own);
  for (const e of existing) {
    const k = collisionKey(e);
    if (k !== ownKey) taken.add(k);
  }
  if (!taken.has(collisionKey(name))) return name;
  const dot = name.toLowerCase().endsWith(NOTE_EXTENSION)
    ? name.length - NOTE_EXTENSION.length
    : name.length;
  const stem = name.slice(0, dot);
  const ext = name.slice(dot);
  for (let n = 2; ; n++) {
    const candidate = stem + collisionSuffix(n) + ext;
    if (!taken.has(collisionKey(candidate))) return candidate;
  }
}
