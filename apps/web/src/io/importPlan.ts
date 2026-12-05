// Pure planning of an import (FORMAT.md 4): decode, adopt, detect id conflicts. Imported text is
// only ever stored as text, never executed or rendered as HTML.
import {
  adoptNote,
  formatDateTime,
  parseNote,
  updateMetadata,
  type DateTimeString,
  type Ulid,
} from "@postapad/core";

export interface ImportFile {
  readonly name: string;
  readonly bytes: Uint8Array;
  /** The file's last-modified time (ms), used as `created` of an adopted note. */
  readonly lastModified?: number;
}

export type RefusedReason =
  | "unsupported-type"
  | "invalid-utf8"
  | "invalid-frontmatter"
  | "invalid-id"
  | "reserved"
  /** Storing the file failed (set by the import action, not by planning). */
  | "store-failed";

export type ImportItem =
  /** Stored as is (new id) or adopted. */
  | { readonly status: "ready"; readonly name: string; readonly text: string; readonly id: string }
  /** Valid id that is already taken; needs a decision. */
  | {
      readonly status: "conflict";
      readonly name: string;
      readonly text: string;
      readonly id: string;
    }
  | { readonly status: "refused"; readonly name: string; readonly reason: RefusedReason };

export interface ImportContext {
  readonly now: number;
  /** Offset to write, in minutes east of UTC; defaults to the device offset. */
  readonly offsetMinutes?: number;
  readonly newId: () => Ulid;
}

const EXTENSIONS = [".md", ".markdown", ".txt"];

export function isImportable(name: string): boolean {
  const n = name.toLowerCase();
  return EXTENSIONS.some((e) => n.endsWith(e));
}

/** Strict UTF-8 decoding that keeps a BOM as U+FEFF. Returns `null` for invalid UTF-8. */
export function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * True for a path inside a folder whose name starts with `.` (`.postapad/labels.json`, `.git/...`): such
 * files are never notes (FORMAT.md 5.1), so importing them as notes is refused. Label definitions in an
 * archive are not imported over the vault's own.
 */
export function isReservedPath(name: string): boolean {
  const parts = name.split(/[\\/]/u);
  return parts.slice(0, -1).some((p) => p.startsWith(".") && p !== "." && p !== "..");
}

/** Base name only (no folder), as stored in `source`. */
export function baseName(name: string): string {
  const parts = name.split(/[\\/]/u);
  return parts[parts.length - 1] ?? name;
}

/** The file's own date, or `now` when it is missing or cannot be written (year past 9999). */
function createdStamp(f: ImportFile, ctx: ImportContext): DateTimeString {
  if (f.lastModified !== undefined && Number.isFinite(f.lastModified)) {
    try {
      return formatDateTime(f.lastModified, ctx.offsetMinutes);
    } catch {
      // fall through to the import time
    }
  }
  return formatDateTime(ctx.now, ctx.offsetMinutes);
}

/**
 * Plans every file. `existingIds` are the ids already stored (trash included), upper case. A valid
 * id is kept byte for byte; a file without an id is adopted (id, created, updated, postapad, and
 * `source` = original file name). Files that cannot be stored safely are refused, never altered.
 */
export function planImport(
  files: readonly ImportFile[],
  existingIds: ReadonlySet<string>,
  ctx: ImportContext,
): ImportItem[] {
  const seen = new Set(existingIds);
  const out: ImportItem[] = [];
  for (const f of files) {
    const name = baseName(f.name);
    if (isReservedPath(f.name)) {
      out.push({ status: "refused", name, reason: "reserved" });
      continue;
    }
    if (!isImportable(name)) {
      out.push({ status: "refused", name, reason: "unsupported-type" });
      continue;
    }
    const text = decodeUtf8Strict(f.bytes);
    if (text === null) {
      out.push({ status: "refused", name, reason: "invalid-utf8" });
      continue;
    }
    const note = parseNote(text);
    if (note.id !== null) {
      const id = note.id.toUpperCase();
      out.push({ status: seen.has(id) ? "conflict" : "ready", name, text, id });
      seen.add(id);
      continue;
    }
    if (note.metadata.state === "invalid") {
      out.push({ status: "refused", name, reason: "invalid-frontmatter" });
      continue;
    }
    try {
      const id = ctx.newId();
      const created = createdStamp(f, ctx);
      const updated = formatDateTime(ctx.now, ctx.offsetMinutes);
      let adopted = adoptNote(text, { id, created, updated });
      if (!parseNote(adopted).entries.some((e) => e.key === "source")) {
        adopted = updateMetadata(adopted, { source: name });
      }
      seen.add(id.toUpperCase());
      out.push({ status: "ready", name, text: adopted, id: id.toUpperCase() });
    } catch {
      out.push({ status: "refused", name, reason: "invalid-id" });
    }
  }
  return out;
}

/** The text of a conflicting item with a new id; every other byte is kept. */
export function withNewId(text: string, id: Ulid): string {
  return updateMetadata(text, { id }, { allowIdChange: true });
}
