// Input checks and text facts shared by storage backends (docs/STORAGE.md).
// Pure TypeScript: no DOM, Node or Electron APIs.

import { displayTitle } from "../content/title";
import {
  ATTACHMENTS_DIR,
  FILENAME_FORBIDDEN_CHARS,
  UNTITLED,
  WINDOWS_RESERVED_NAMES,
} from "../format/constants";
import { collisionKey } from "../format/filename";
import { parseNote } from "../format/parse";
import type {
  FrontmatterState,
  GroupPath,
  KnownMetadata,
  ReadOnlyReason,
  Ulid,
} from "../format/types";
import { isUlid } from "../format/ulid";
import { utf8Length } from "../format/utf8";
import { StorageError } from "./errors";
import type { VaultFileDir, VaultFileName } from "./types";

/** Longest folder or attachment name, in UTF-8 bytes (common file system limit). */
export const MAX_NAME_BYTES = 255;

const RESERVED = new Set<string>(WINDOWS_RESERVED_NAMES.map((n) => n.toLowerCase()));
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Upper-case id, or `invalid-input`. */
export function normalizeId(id: string): Ulid {
  if (!isUlid(id)) throw new StorageError("invalid-input", "Not a valid note id.");
  return id.toUpperCase() as Ulid;
}

/** Key for comparing folder and attachment names: the same `collisionKey` as file names (FORMAT.md §5.3). */
export const nameKey = collisionKey;

export { utf8Length };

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

/** Text-derived summary fields (`NoteSummary`), from a read-only parse. */
export interface TextFacts {
  readonly frontmatter: FrontmatterState;
  readonly metadata: KnownMetadata;
  readonly textId: Ulid | null;
  readonly readOnly: ReadOnlyReason | null;
  readonly size: number;
  /** Display title (`NoteSummary.title`). */
  readonly title: string | null;
}

/**
 * The frontmatter `title` when not blank, else the title derived from the body (FORMAT.md §3.5); `null` when
 * neither gives one (the derivation falls back to `Untitled`), so the app can show its own placeholder.
 */
function summaryTitle(parsed: ReturnType<typeof parseNote>): string | null {
  const own = parsed.metadata.known.title;
  if (own !== undefined && own.trim() !== "") return own;
  const derived = displayTitle(parsed);
  return derived === UNTITLED ? null : derived;
}

export function textFacts(text: string): TextFacts {
  const parsed = parseNote(text);
  return {
    frontmatter: parsed.metadata.state,
    metadata: parsed.metadata.known,
    textId: parsed.id === null ? null : (parsed.id.toUpperCase() as Ulid),
    readOnly: parsed.readOnly,
    size: utf8Length(text),
    title: summaryTitle(parsed),
  };
}

/** Vault files storage carries (`.postapad/<name>`); compared exactly. */
export const VAULT_FILE_NAMES: readonly VaultFileName[] = ["labels.json"];

/** The folders of vault files (`.postapad/<dir>/<id>.md`). */
export const VAULT_FILE_DIRS: readonly VaultFileDir[] = ["skills"];

/** Windows device names: a file with one of these stems cannot be stored there (fixtures/vault-file-names.json). */
const RESERVED_STEM = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/** True for a skill id that would be a Windows device name (`con`, `nul`, `com1`, ...). */
export const isReservedFileStem = (stem: string): boolean => RESERVED_STEM.test(stem);

const SKILL_FILE_RE = /^skills\/([a-z0-9][a-z0-9-]{0,39})\.md$/;
/** True for `skills/<id>.md` with a valid id that is not a Windows device name. */
export const isSkillFileName = (name: string): boolean => {
  const m = SKILL_FILE_RE.exec(name);
  return m !== null && !RESERVED_STEM.test(m[1]!);
};

/** Checks a vault file name against the allowlist (`labels.json` or `skills/<id>.md`). */
export function checkVaultFileName(name: string): VaultFileName {
  if (
    typeof name !== "string" ||
    !((VAULT_FILE_NAMES as readonly string[]).includes(name) || isSkillFileName(name))
  ) {
    throw new StorageError("invalid-input", "Not a known vault file name.");
  }
  return name as VaultFileName;
}

/** Checks a vault file name that lives in a folder (`skills/<id>.md`); `labels.json` is `invalid-input`. */
export function checkFolderVaultFileName(name: string): VaultFileName {
  const n = checkVaultFileName(name);
  if (!isSkillFileName(n)) throw new StorageError("invalid-input", "Not a folder vault file.");
  return n;
}

/** Checks a vault file folder name. */
export function checkVaultFileDir(dir: string): VaultFileDir {
  if (!(VAULT_FILE_DIRS as readonly string[]).includes(dir)) {
    throw new StorageError("invalid-input", "Not a known vault file folder.");
  }
  return dir as VaultFileDir;
}

/**
 * A retention policy as given by a caller: exactly `keepAllDays`, `dailyDays` and `cap`, each an integer from 0 to
 * 2^32 - 1, else `invalid-input` (the same rule the sidecar applies). Absent (or null) means "do not prune".
 */
export function checkRetention<T>(policy: T): T {
  const bad = (): never => {
    throw new StorageError("invalid-input", "Not a valid retention policy.");
  };
  if (policy === undefined || policy === null) return policy;
  if (typeof policy !== "object" || Array.isArray(policy)) return bad();
  const o = policy as Record<string, unknown>;
  if (Object.keys(o).length !== 3) return bad();
  for (const k of ["keepAllDays", "dailyDays", "cap"]) {
    const v = o[k];
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 4_294_967_295) return bad();
  }
  return policy;
}

/** A revision id as given by a caller: a non-empty string of at most 64 characters, else `invalid-input`. */
export function checkRevisionId(id: unknown): string {
  if (typeof id !== "string" || id === "" || id.length > 64) {
    throw new StorageError("invalid-input", "Not a valid revision id.");
  }
  return id;
}
