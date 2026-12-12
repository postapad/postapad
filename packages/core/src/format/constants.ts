// Constants of the note file format v1. The contract is docs/FORMAT.md;
// keep this file in sync with it. Pure data: no DOM, Node or Electron APIs.

/** Format version written in the `postapad` frontmatter key (FORMAT.md §7). */
export const FORMAT_VERSION = 1;

/**
 * Version of the note parser (`parseNote`) and of the facts derived from it (`textFacts`: title, metadata, ...).
 * Bump it in the same change as any change to parsing or to those facts; stores that cache facts (the browser
 * database's summaries, the desktop engine's scan index) derive them again when it differs. Kept equal to
 * `PARSER_VERSION` of the Rust twin.
 */
export const PARSER_VERSION = 4;

/** Frontmatter delimiter line content, without trailing spaces/tabs or line ending (§3.1). */
export const FRONTMATTER_DELIMITER = "---";

/** UTF-8 byte order mark as a decoded string; kept if present, never added (§2). */
export const BOM = "\uFEFF";

/** Line ending used for new files (§2.2). */
export const DEFAULT_LINE_ENDING = "\n";

/** Known frontmatter keys in canonical write order (§3.4). */
export const NOTE_KEYS = [
  "id",
  "created",
  "updated",
  "title",
  "topics",
  "labels",
  "start",
  "due",
  "color",
  "shape",
  "code",
  "pinned",
  "archived",
  "overview",
  "source",
  "ai-chat",
  "postapad",
] as const;

/** Keys every note created or adopted by Postapad gets (§3.4, §4). */
export const REQUIRED_WRITE_KEYS = ["id", "created", "updated", "postapad"] as const;

/** Note colors defined in v1; the first is the default (§3.6). */
export const NOTE_COLORS = [
  "yellow",
  "orange",
  "red",
  "pink",
  "purple",
  "blue",
  "teal",
  "green",
  "gray",
] as const;
export const DEFAULT_NOTE_COLOR = "yellow";

/** Note shapes defined in v1; the first is the default (§3.6). */
export const NOTE_SHAPES = ["square", "rounded", "circle"] as const;
export const DEFAULT_NOTE_SHAPE = "square";

/** ULID: 26 Crockford base32 chars, first char 0-7 (§4). Case-insensitive. */
export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i;
export const ULID_LENGTH = 26;

/**
 * RFC 3339 date-time with seconds and explicit offset (§3.3).
 * Fractional seconds accepted on read; Postapad writes whole seconds.
 */
export const DATE_TIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * A valid date-time (§3.3): `DATE_TIME_PATTERN` with a real calendar date (Gregorian leap
 * years), hour 00-23, minute 00-59, second 00-60 and an offset of at most 23:59.
 */
export function isDateTime(s: unknown): s is string {
  if (typeof s !== "string" || !DATE_TIME_PATTERN.test(s)) return false;
  const n = (from: number): number => Number(s.slice(from, from + 2));
  const y = Number(s.slice(0, 4));
  const m = n(5);
  const d = n(8);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = m === 2 ? (leap ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
  if (m < 1 || m > 12 || d < 1 || d > days || n(11) > 23 || n(14) > 59 || n(17) > 60) {
    return false;
  }
  const off = s.length - 6;
  return s.endsWith("Z") || (n(off + 1) <= 23 && n(off + 4) <= 59);
}

/** A date string `YYYY-MM-DD` naming a real Gregorian date (§3.3). */
export function isDateString(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(5, 7));
  const d = Number(s.slice(8, 10));
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const days = m === 2 ? (leap ? 29 : 28) : m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
  return m >= 1 && m <= 12 && d >= 1 && d <= days;
}

/** A valid `start` / `due` value: a date string or a valid date-time (§3.3). */
export function isDateOrDateTime(s: unknown): s is string {
  return isDateString(s) || isDateTime(s);
}

/** Note file extension; matched case-insensitively on read, written lower case (§5.1). */
export const NOTE_EXTENSION = ".md";

/** Postapad's own folder at the vault root; never contains notes (§5.1). */
export const VAULT_META_DIR = ".postapad";

/** Reserved for attachments at the vault root; never a group (§5.1). */
export const ATTACHMENTS_DIR = "attachments";

/** Separator of group paths and vault paths (§5.2). */
export const PATH_SEPARATOR = "/";

/** File naming strategies (§5.3). Values are what the vault setting stores. */
export const FILENAME_STRATEGIES = ["title", "title-id", "date-title", "id"] as const;
export const DEFAULT_FILENAME_STRATEGY = "title";
export const DEFAULT_RENAME_ON_TITLE_CHANGE = true;

/** Separator between title and id8 in the `title-id` strategy (§5.3). */
export const TITLE_ID_SEPARATOR = "--";
/** Number of trailing id characters used by the `title-id` strategy (§5.3). */
export const ID8_LENGTH = 8;

/** Fallback title and file name stem; never localized (§3.5, §5.3). */
export const UNTITLED = "Untitled";

/** Maximum file name stem length in UTF-8 bytes, before collision suffix (§5.3). */
export const FILENAME_MAX_STEM_BYTES = 100;

/**
 * A run of characters replaced by FILENAME_REPLACEMENT (§5.3 step 2).
 * Not global (a shared global RegExp is stateful); to replace all runs use
 * `new RegExp(FILENAME_FORBIDDEN_CHARS.source, "gu")`.
 */
// eslint-disable-next-line no-control-regex -- control characters are forbidden in file names on purpose
export const FILENAME_FORBIDDEN_CHARS = /[<>:"/\\|?*\u0000-\u001F\u007F]+/u;
export const FILENAME_REPLACEMENT = "-";

/** Windows reserved device names, compared case-insensitively (§5.3 step 6). */
export const WINDOWS_RESERVED_NAMES = [
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
] as const;
/** Appended to a stem that is a Windows reserved name (§5.3 step 6). */
export const RESERVED_NAME_SUFFIX = "_";

/** Collision suffix: ` (2)`, ` (3)`, ... before the extension (§5.3). */
export const collisionSuffix = (n: number): string => ` (${n})`;

/** Strikethrough marker wrapping a resolved label: `~~[name]~~` (§6.2). */
export const LABEL_RESOLVED_MARKER = "~~";
