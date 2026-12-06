// Attachment names for embeds (docs/FORMAT.md §6.5): naming a picked file, keeping names unique per
// note, and finding the attachment an embed names. Pure TypeScript: no DOM, Node or Electron APIs.

import { collisionSuffix } from "../format/constants";
import { collisionKey, sanitizeTitle } from "../format/filename";
import { isWhitespace } from "../format/lines";
import { isUlid } from "../format/ulid";
import { nameProblem } from "../storage/validate";

/** Longest extension kept apart from the stem when a picked file name is cleaned, `.` included. */
const MAX_EXTENSION = 16;
/** Characters dropped from an extension: file-name-forbidden and control characters (and whitespace). */
// eslint-disable-next-line no-control-regex -- control characters cannot be part of a file name
const EXTENSION_DROP = /[<>:"/\\|?*\u0000-\u001F\u007F-\u009F]/u;

const cleanExtension = (ext: string): string =>
  Array.from(ext.normalize("NFC"))
    .filter((c) => !isWhitespace(c) && !EXTENSION_DROP.test(c))
    .join("");

/** True when `name` can be an attachment name (one file name; the storage folder-name rules). */
export function isValidAttachmentName(name: string): boolean {
  return nameProblem(name) === null;
}

/** `name` split before its last `.` (not a leading one): stem and extension (`""` when none). */
function splitExtension(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? { stem: name.slice(0, dot), ext: name.slice(dot) } : { stem: name, ext: "" };
}

/**
 * A valid attachment name for a file the user picked: the base name (after the last `/` or `\`), its
 * stem cleaned like a title (FORMAT.md §5.3 sanitizing: whitespace runs to one space, forbidden and
 * control characters to `-`, dots and spaces trimmed, at most 100 bytes, Windows device names get
 * `_`, empty gives `Untitled`) and a short extension kept with whitespace, forbidden and control
 * characters removed.
 */
export function attachmentNameFor(fileName: string): string {
  // Leading whitespace and dots go first: `.hidden` has no extension (a name cannot start with `.`).
  let base = fileName.split(/[\\/]/u).pop() ?? "";
  let from = 0;
  while (from < base.length && (base[from] === "." || isWhitespace(base[from]))) from++;
  base = base.slice(from);
  const { stem, ext } = splitExtension(base);
  const keep = ext.length > 1 && ext.length <= MAX_EXTENSION;
  const cleanExt = keep ? cleanExtension(ext.slice(1)) : "";
  const name = sanitizeTitle(keep ? stem : base) + (cleanExt === "" ? "" : `.${cleanExt}`);
  return isValidAttachmentName(name) ? name : sanitizeTitle("");
}

/**
 * `name`, or `name` with ` (2)`, ` (3)`, ... before its extension, so that it differs from every
 * name in `existing` after NFC and case folding (the file-name collision rule, FORMAT.md §5.3).
 */
export function uniqueAttachmentName(name: string, existing: Iterable<string>): string {
  const taken = new Set<string>();
  for (const e of existing) taken.add(collisionKey(e));
  // A bare ULID would read back as a note embed (FORMAT.md §6.5), so it counts as taken.
  if (!taken.has(collisionKey(name)) && !isUlid(name.trim().toUpperCase())) return name;
  const { stem, ext } = splitExtension(name);
  for (let n = 2; ; n++) {
    const candidate = stem + collisionSuffix(n) + ext;
    if (!taken.has(collisionKey(candidate))) return candidate;
  }
}

/**
 * The stored attachment an embed's `name` refers to (FORMAT.md §6.5): the name itself when stored,
 * else the stored name equal to it after NFC and case folding; `null` when there is none or `name`
 * is not a valid attachment name.
 */
export function matchAttachment(name: string, stored: readonly string[]): string | null {
  if (!isValidAttachmentName(name)) return null;
  if (stored.includes(name)) return name;
  const key = collisionKey(name);
  return stored.find((s) => collisionKey(s) === key) ?? null;
}
