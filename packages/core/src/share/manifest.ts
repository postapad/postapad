// Share bundle manifest `postapad-share.json`, version 1 (docs/SHARE.md): types, path rules, strict parsing
// and canonical serialization. Pure TypeScript: no DOM, Node or Electron APIs.
import { VAULT_META_DIR } from "../format/constants";
import { isUlid } from "../format/ulid";
import { parseJsonWithSpans, type JsonNode, type JsonObjectNode } from "../vault/json";

export const SHARE_FORMAT = "postapad-share";
export const SHARE_VERSION = 1;
export const SHARE_MANIFEST_PATH = "postapad-share.json";
export const SHARE_README_PATH = "README.txt";
export const SHARE_ATTACHMENTS_DIR = "attachments";
/** A manifest larger than this is refused before it is parsed (8 MiB). */
export const SHARE_MANIFEST_MAX_BYTES = 8 * 1024 * 1024;

/** A key the reader does not know, kept with its value so a rewritten manifest still carries it. */
export type ShareExtra = readonly (readonly [key: string, value: unknown])[];

export interface ShareNoteEntry {
  readonly id: string;
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly extra?: ShareExtra;
}

export interface ShareAttachmentEntry {
  readonly noteId: string;
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly extra?: ShareExtra;
}

export interface ShareVaultFileEntry {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly extra?: ShareExtra;
}

export interface ShareManifest {
  readonly format: typeof SHARE_FORMAT;
  readonly version: number;
  readonly created: string;
  readonly generator: string;
  readonly notes: readonly ShareNoteEntry[];
  readonly attachments: readonly ShareAttachmentEntry[];
  readonly vaultFiles: readonly ShareVaultFileEntry[];
  readonly extra?: ShareExtra;
}

/** Whole-bundle refusal reasons (docs/SHARE.md, "Reading"). */
export type ShareBundleError =
  | "not-a-zip"
  | "unsupported-zip"
  | "corrupt-zip"
  | "manifest-too-large"
  | "invalid-manifest"
  | "not-a-share-bundle"
  | "newer-version";

/** Per-item verdicts, in the order the reader checks them; the first failing check wins. */
export type ShareItemVerdict =
  | "ok"
  | "invalid-entry"
  | "unsafe-path"
  | "invalid-path"
  | "duplicate-path"
  | "duplicate-id"
  | "orphan-attachment"
  | "missing"
  | "size-mismatch"
  | "sha256-mismatch"
  | "id-mismatch";

/** `YYYY-MM-DDTHH:MM:SSZ` (UTC, seconds). */
export const SHARE_CREATED_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SIZE_TEXT = /^(?:0|[1-9][0-9]*)$/;
// Control characters (general category Cc) and unpaired surrogates.
const UNSAFE_CHAR =
  // eslint-disable-next-line no-control-regex -- the point of this pattern is to find control characters
  /[\u0000-\u001f\u007f-\u009f]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

/**
 * True when `path` could escape or confuse an extraction folder: empty, absolute (`/x`, `C:x`), a backslash,
 * a control character or unpaired surrogate, or an empty, `.` or `..` segment.
 */
export function isUnsafeSharePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || /^[A-Za-z]:/.test(path))
    return true;
  if (UNSAFE_CHAR.test(path)) return true;
  return path.split("/").some((s) => s === "" || s === "." || s === "..");
}

/** A note path: ends in `.md` (any case) and no folder or file name starts with `.`. */
export function isNoteSharePath(path: string): boolean {
  return /\.md$/i.test(path) && !path.split("/").some((s) => s.startsWith("."));
}

/** An attachment path: exactly `attachments/<noteId>/<name>`. */
export function isAttachmentSharePath(path: string, noteId: string): boolean {
  const parts = path.split("/");
  return parts.length === 3 && parts[0] === SHARE_ATTACHMENTS_DIR && parts[1] === noteId;
}

/** A vault file path: exactly `.postapad/<name>`. */
export function isVaultFileSharePath(path: string): boolean {
  const parts = path.split("/");
  return parts.length === 2 && parts[0] === VAULT_META_DIR;
}

// ---- JSON helpers ----

function toValue(node: JsonNode): unknown {
  switch (node.type) {
    case "object": {
      const o: Record<string, unknown> = {};
      for (const m of node.members) o[m.key] = toValue(m.value);
      return o;
    }
    case "array":
      return node.items.map(toValue);
    case "null":
      return null;
    default:
      return node.value;
  }
}

const member = (o: JsonObjectNode, key: string): JsonNode | undefined =>
  o.members.find((m) => m.key === key)?.value;

const extraOf = (o: JsonObjectNode, known: readonly string[]): ShareExtra =>
  o.members.filter((m) => !known.includes(m.key)).map((m) => [m.key, toValue(m.value)] as const);

const str = (n: JsonNode | undefined): string | null => (n?.type === "string" ? n.value : null);

function size(n: JsonNode | undefined, text: string): number | null {
  if (n?.type !== "number" || !SIZE_TEXT.test(text.slice(n.start, n.end))) return null;
  return n.value <= 0xffffffff ? n.value : null;
}

function sha(n: JsonNode | undefined): string | null {
  const s = str(n);
  return s !== null && SHA256_PATTERN.test(s) ? s : null;
}

const NOTE_KEYS = ["id", "path", "size", "sha256"];
const ATTACHMENT_KEYS = ["noteId", "path", "size", "sha256"];
const VAULT_KEYS = ["path", "size", "sha256"];
const TOP_KEYS = [
  "format",
  "version",
  "created",
  "generator",
  "notes",
  "attachments",
  "vaultFiles",
];

/** One manifest list element: the entry, or `null` when it is not an object with the required, well-typed fields. */
export interface ShareRawItem<T> {
  readonly entry: T | null;
  /** The `path` string when present, even for an invalid entry. */
  readonly path: string | null;
}

export type ShareManifestParse =
  | {
      readonly ok: true;
      readonly manifest: ShareManifest;
      readonly notes: readonly ShareRawItem<ShareNoteEntry>[];
      readonly attachments: readonly ShareRawItem<ShareAttachmentEntry>[];
      readonly vaultFiles: readonly ShareRawItem<ShareVaultFileEntry>[];
    }
  | {
      readonly ok: false;
      readonly error: "invalid-manifest" | "not-a-share-bundle" | "newer-version";
      readonly message: string;
    };

/**
 * Parses manifest text (strict JSON, duplicate member names refused). Checks, in order: JSON object, `format`,
 * `version`, then the other top-level fields. List elements with a wrong shape do not fail the manifest: they come
 * back with `entry: null` so the reader can refuse just that item.
 */
export function parseShareManifest(text: string): ShareManifestParse {
  const fail = (
    error: "invalid-manifest" | "not-a-share-bundle" | "newer-version",
    message: string,
  ): ShareManifestParse => ({ ok: false, error, message });
  let root: JsonNode;
  try {
    root = parseJsonWithSpans(text);
  } catch (e) {
    return fail("invalid-manifest", e instanceof Error ? e.message : String(e));
  }
  if (root.type !== "object") return fail("invalid-manifest", "The manifest is not a JSON object.");
  if (str(member(root, "format")) !== SHARE_FORMAT)
    return fail("not-a-share-bundle", `\`format\` is not "${SHARE_FORMAT}".`);
  const v = member(root, "version");
  if (v?.type !== "number" || !/^[1-9][0-9]*$/.test(text.slice(v.start, v.end)))
    return fail("invalid-manifest", "`version` must be a positive integer.");
  if (v.value > SHARE_VERSION)
    return fail("newer-version", `Version ${String(v.value)} is newer than this reader.`);
  const created = str(member(root, "created"));
  const generator = str(member(root, "generator"));
  if (created === null || generator === null)
    return fail("invalid-manifest", "`created` and `generator` must be strings.");
  const lists: Partial<Record<"notes" | "attachments" | "vaultFiles", readonly JsonNode[]>> = {};
  for (const key of ["notes", "attachments", "vaultFiles"] as const) {
    const n = member(root, key);
    if (n === undefined) lists[key] = [];
    else if (n.type === "array") lists[key] = n.items;
    else return fail("invalid-manifest", `\`${key}\` must be an array.`);
  }
  const pathOf = (n: JsonNode): string | null =>
    n.type === "object" ? str(member(n, "path")) : null;

  const notes = (lists.notes ?? []).map((n): ShareRawItem<ShareNoteEntry> => {
    if (n.type !== "object") return { entry: null, path: null };
    const id = str(member(n, "id"));
    const path = str(member(n, "path"));
    const sz = size(member(n, "size"), text);
    const h = sha(member(n, "sha256"));
    if (id === null || !isUlid(id) || path === null || sz === null || h === null)
      return { entry: null, path };
    return { entry: { id, path, size: sz, sha256: h, extra: extraOf(n, NOTE_KEYS) }, path };
  });
  const attachments = (lists.attachments ?? []).map((n): ShareRawItem<ShareAttachmentEntry> => {
    if (n.type !== "object") return { entry: null, path: null };
    const noteId = str(member(n, "noteId"));
    const path = str(member(n, "path"));
    const sz = size(member(n, "size"), text);
    const h = sha(member(n, "sha256"));
    if (noteId === null || !isUlid(noteId) || path === null || sz === null || h === null)
      return { entry: null, path };
    return {
      entry: { noteId, path, size: sz, sha256: h, extra: extraOf(n, ATTACHMENT_KEYS) },
      path,
    };
  });
  const vaultFiles = (lists.vaultFiles ?? []).map((n): ShareRawItem<ShareVaultFileEntry> => {
    if (n.type !== "object") return { entry: null, path: null };
    const path = str(member(n, "path"));
    const sz = size(member(n, "size"), text);
    const h = sha(member(n, "sha256"));
    if (path === null || sz === null || h === null) return { entry: null, path: pathOf(n) };
    return { entry: { path, size: sz, sha256: h, extra: extraOf(n, VAULT_KEYS) }, path };
  });
  const keep = <T>(items: readonly ShareRawItem<T>[]): T[] =>
    items.flatMap((i) => (i.entry ? [i.entry] : []));
  return {
    ok: true,
    manifest: {
      format: SHARE_FORMAT,
      version: v.value,
      created,
      generator,
      notes: keep(notes),
      attachments: keep(attachments),
      vaultFiles: keep(vaultFiles),
      extra: extraOf(root, TOP_KEYS),
    },
    notes,
    attachments,
    vaultFiles,
  };
}

function withExtra(known: Record<string, unknown>, extra: ShareExtra | undefined): object {
  const o: Record<string, unknown> = { ...known };
  for (const [k, val] of extra ?? []) if (!(k in o)) o[k] = val;
  return o;
}

/**
 * Canonical manifest bytes as text: UTF-8 JSON, keys in spec order (unknown keys after them, as read), 2-space
 * indent, LF, final newline.
 */
export function serializeShareManifest(m: ShareManifest): string {
  const obj = withExtra(
    {
      format: m.format,
      version: m.version,
      created: m.created,
      generator: m.generator,
      notes: m.notes.map((e) =>
        withExtra({ id: e.id, path: e.path, size: e.size, sha256: e.sha256 }, e.extra),
      ),
      attachments: m.attachments.map((e) =>
        withExtra({ noteId: e.noteId, path: e.path, size: e.size, sha256: e.sha256 }, e.extra),
      ),
      vaultFiles: m.vaultFiles.map((e) =>
        withExtra({ path: e.path, size: e.size, sha256: e.sha256 }, e.extra),
      ),
    },
    m.extra,
  );
  return JSON.stringify(obj, null, 2) + "\n";
}
