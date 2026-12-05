// Input checks and text facts shared by storage backends (docs/STORAGE.md).
// Pure TypeScript: no DOM, Node or Electron APIs.

import {
  ATTACHMENTS_DIR,
  FILENAME_FORBIDDEN_CHARS,
  WINDOWS_RESERVED_NAMES,
} from "../format/constants";
import { parseNote } from "../format/parse";
import type {
  FrontmatterState,
  GroupPath,
  KnownMetadata,
  ReadOnlyReason,
  Ulid,
} from "../format/types";
import { isUlid } from "../format/ulid";
import { StorageError } from "./errors";

/** Longest folder or attachment name, in UTF-8 bytes (common file system limit). */
export const MAX_NAME_BYTES = 255;

const RESERVED = new Set<string>(WINDOWS_RESERVED_NAMES.map((n) => n.toLowerCase()));
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Upper-case id, or `invalid-input`. */
export function normalizeId(id: string): Ulid {
  if (!isUlid(id)) throw new StorageError("invalid-input", "Not a valid note id.");
  return id.toUpperCase() as Ulid;
}

/** Key for comparing folder and attachment names: NFC + case folding (FORMAT.md §5.3). */
export function nameKey(name: string): string {
  return name.normalize("NFC").toUpperCase().toLowerCase();
}

/** Key of a whole group path: `nameKey` of each segment. */
export function groupKey(path: GroupPath): string {
  return path === "" ? "" : path.split("/").map(nameKey).join("/");
}

/** Why `name` cannot be a folder or attachment name, or `null` when it can. */
export function nameProblem(name: string): string | null {
  if (name === "") return "empty name";
  if (name.startsWith(".")) return "name starts with a dot";
  if (FILENAME_FORBIDDEN_CHARS.test(name)) return "forbidden character";
  if (name !== name.trim()) return "leading or trailing whitespace";
  if (name.endsWith(".")) return "trailing dot";
  if (LONE_SURROGATE.test(name)) return "lone surrogate";
  if (utf8Length(name) > MAX_NAME_BYTES) return "name too long";
  const stem = name.split(".")[0]!;
  if (RESERVED.has(stem.toLowerCase())) return "reserved device name";
  return null;
}

/**
 * Checks a group path. `""` (vault root) is allowed only with `allowRoot`.
 * Rejects empty, dot-prefixed and reserved segments and a root `attachments` folder.
 */
export function checkGroupPath(path: GroupPath, allowRoot: boolean): GroupPath {
  if (typeof path !== "string")
    throw new StorageError("invalid-input", "Group path must be a string.");
  if (path === "") {
    if (allowRoot) return path;
    throw new StorageError("invalid-input", "The vault root is not a group.");
  }
  const segments = path.split("/");
  for (const segment of segments) {
    const problem = nameProblem(segment);
    if (problem) throw new StorageError("invalid-input", `Invalid group path: ${problem}.`);
  }
  if (nameKey(segments[0]!) === ATTACHMENTS_DIR) {
    throw new StorageError("invalid-input", "Invalid group path: reserved folder.");
  }
  return path;
}

/** Checks an attachment file name (one path segment). */
export function checkBlobName(name: string): string {
  if (typeof name !== "string") throw new StorageError("invalid-input", "Name must be a string.");
  const problem = nameProblem(name);
  if (problem) throw new StorageError("invalid-input", `Invalid attachment name: ${problem}.`);
  return name;
}

/** Rejects text that cannot be stored as UTF-8 (lone surrogates). */
export function checkText(text: string): string {
  if (typeof text !== "string") throw new StorageError("invalid-input", "Text must be a string.");
  if (LONE_SURROGATE.test(text)) {
    throw new StorageError(
      "invalid-input",
      "Text has a lone surrogate and cannot be stored as UTF-8.",
    );
  }
  return text;
}

/** Number of UTF-8 bytes of a well-formed string. */
export function utf8Length(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const d = text.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** Text-derived summary fields (`NoteSummary`), from a read-only parse. */
export interface TextFacts {
  readonly frontmatter: FrontmatterState;
  readonly metadata: KnownMetadata;
  readonly textId: Ulid | null;
  readonly readOnly: ReadOnlyReason | null;
  readonly size: number;
}

export function textFacts(text: string): TextFacts {
  const parsed = parseNote(text);
  return {
    frontmatter: parsed.metadata.state,
    metadata: parsed.metadata.known,
    textId: parsed.id === null ? null : (parsed.id.toUpperCase() as Ulid),
    readOnly: parsed.readOnly,
    size: utf8Length(text),
  };
}
