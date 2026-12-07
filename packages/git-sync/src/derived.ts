// Derived repository files (docs/GIT-SYNC.md section 3.3): trash records, attachment metadata, the
// vault identity file and the skipped-files list. Compact JSON, object keys sorted by code point, no
// final newline: the byte form the sidecar writes (Rust `serde_json` with sorted maps).

import { compareCodePoints } from "./bytes";

export type CanonicalJson =
  null | boolean | number | string | readonly CanonicalJson[] | CanonicalObject;

export interface CanonicalObject {
  readonly [key: string]: CanonicalJson;
}

function quote(s: string): string {
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)) {
    throw new RangeError("lone surrogate in JSON string");
  }
  // JSON.stringify escapes exactly what serde_json does: `"`, `\`, and control characters
  // (`\b \f \n \r \t`, others `\u00xx` in lower case); everything else stays as UTF-8.
  return JSON.stringify(s);
}

/** Compact JSON with object keys sorted by code point. Numbers must be safe integers. */
export function canonicalJson(value: CanonicalJson): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isSafeInteger(value)) throw new RangeError("only integers are written");
      return String(value);
    case "string":
      return quote(value);
  }
  if (Array.isArray(value)) {
    return `[${(value as readonly CanonicalJson[]).map(canonicalJson).join(",")}]`;
  }
  const obj = value as Readonly<Record<string, CanonicalJson>>;
  const keys = Object.keys(obj).sort(compareCodePoints);
  return `{${keys.map((k) => `${quote(k)}:${canonicalJson(obj[k] as CanonicalJson)}`).join(",")}}`;
}

/** `.postapad/trash/notes/<ID>/trash.json`. `trashedAt` is epoch milliseconds. */
export function trashMetaJson(meta: {
  readonly fileName: string;
  readonly group: string;
  readonly trashedAt: number;
}): string {
  return canonicalJson({
    fileName: meta.fileName,
    group: meta.group,
    trashedAt: meta.trashedAt,
    v: 1,
  });
}

/** One attachment of a note in `.postapad/blobs/<ID>.json`. */
export interface BlobMetaEntry {
  readonly type: string;
  readonly trashedAt: number | null;
}

/**
 * `.postapad/blobs/<ID>.json`, or `null` when there is no entry (then there is no file).
 * Only attachments that are committed belong in `files`.
 */
export function blobMetaJson(files: ReadonlyMap<string, BlobMetaEntry>): string | null {
  if (files.size === 0) return null;
  const out: Record<string, CanonicalJson> = {};
  for (const [name, e] of files) out[name] = { trashedAt: e.trashedAt, type: e.type };
  return canonicalJson({ files: out, v: 1 });
}

/** `.postapad/vault.json` for a web vault's first push into a repository without one. */
export function vaultJson(vault: {
  readonly id: string;
  readonly fileNaming: string;
  readonly renameOnTitleChange: boolean;
}): string {
  return canonicalJson({
    fileNaming: vault.fileNaming,
    id: vault.id,
    postapadVault: 1,
    renameOnTitleChange: vault.renameOnTitleChange,
  });
}

/** `.postapad/git-skipped.json`, or `null` when nothing is skipped (then there is no file). */
export function gitSkippedJson(files: ReadonlyMap<string, number>): string | null {
  if (files.size === 0) return null;
  const out: Record<string, CanonicalJson> = {};
  for (const [path, size] of files) out[path] = { size };
  return canonicalJson({ files: out, v: 1 });
}

/** Parses `git-skipped.json` text into path to size. Anything malformed reads as empty. */
export function parseGitSkipped(text: string | null): Map<string, number> {
  const out = new Map<string, number>();
  if (text === null) return out;
  try {
    const files = (JSON.parse(text) as { files?: Record<string, { size?: unknown } | null> }).files;
    for (const [path, v] of Object.entries(files ?? {})) {
      if (typeof v?.size === "number") out.set(path, v.size);
    }
  } catch {
    // an unreadable list is treated as empty; the next push rewrites it
  }
  return out;
}

/** Parses `blobs/<ID>.json` text into name to entry. Malformed reads as empty. */
export function parseBlobMeta(text: string): Map<string, BlobMetaEntry> {
  const out = new Map<string, BlobMetaEntry>();
  try {
    const files = (JSON.parse(text) as { files?: Record<string, Record<string, unknown> | null> })
      .files;
    for (const [name, v] of Object.entries(files ?? {})) {
      out.set(name, {
        type: typeof v?.type === "string" ? v.type : "",
        trashedAt: typeof v?.trashedAt === "number" ? v.trashedAt : null,
      });
    }
  } catch {
    // see parseGitSkipped
  }
  return out;
}

/**
 * Trash record stability (section 3.3): the local record is committed only when the remote has none
 * or names another group; otherwise the remote text stays, so `trashedAt` or a collision-suffixed
 * `fileName` alone is never a change. Returns the text to commit.
 */
export function stableTrashMeta(local: string, remote: string | null): string {
  if (remote === null) return local;
  try {
    const l = JSON.parse(local) as { group?: unknown };
    const r = JSON.parse(remote) as { group?: unknown };
    return l.group === r.group ? remote : local;
  } catch {
    return local;
  }
}
