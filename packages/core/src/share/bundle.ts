// Share bundle v1 (docs/SHARE.md): write and open a STORE zip with `postapad-share.json` and `README.txt`.
// Output never depends on the UI language or the device's time zone. Pure TypeScript: no DOM, Node or Electron.
import { parseNote } from "../format/parse";
import { isUlid, sameUlid } from "../format/ulid";
import { sha256Hex, utf8Decode, utf8Encode } from "./bytes";
import {
  SHARE_CREATED_PATTERN,
  SHARE_FORMAT,
  SHARE_MANIFEST_MAX_BYTES,
  SHARE_MANIFEST_PATH,
  SHARE_README_PATH,
  SHARE_VERSION,
  isAttachmentSharePath,
  isNoteSharePath,
  isUnsafeSharePath,
  isVaultFileSharePath,
  parseShareManifest,
  serializeShareManifest,
  type ShareBundleError,
  type ShareExtra,
  type ShareItemVerdict,
  type ShareManifest,
} from "./manifest";
import { ZipError, readZip, writeZip, type DosDateTime, type ZipEntry } from "./zip";

/** Fixed `README.txt` of every bundle (English only, never translated). */
export const SHARE_README_TEXT = `Postapad share bundle
=====================

This ZIP file holds notes shared from Postapad (https://postapad.isaack.dev).

To import it, open Postapad and import this file. Nothing in an existing
note is overwritten: notes you already have are skipped, and a note that
differs from yours is added as a copy.

Without Postapad, unzip it: every note is a plain Markdown (.md) file that
any text editor can open. Folders are note groups.

Contents
- postapad-share.json: the list of files with their sizes and SHA-256 hashes.
- *.md: the notes, byte for byte as they were stored.
- attachments/<note id>/: files attached to a note.
- .postapad/labels.json: the labels the notes use.

For LLMs
- Each .md file is one note: optional YAML frontmatter between two "---"
  lines, then the Markdown body. The frontmatter "id" is the note's
  identity; the file name and the title are not.
- [label] in the body is a label; ~~[label]~~ is a resolved label.
- Note format: https://github.com/postapad/postapad/blob/main/docs/FORMAT.md
- Bundle format: https://github.com/postapad/postapad/blob/main/docs/SHARE.md
`;

export interface ShareNoteInput {
  /** The note's frontmatter `id`. */
  readonly id: string;
  /** `<group path>/<file name>.md`, or just the file name for the root group. */
  readonly path: string;
  /** Exact stored bytes. */
  readonly data: Uint8Array;
}

export interface ShareAttachmentInput {
  readonly noteId: string;
  /** `attachments/<noteId>/<name>`. */
  readonly path: string;
  readonly data: Uint8Array;
}

export interface ShareVaultFileInput {
  /** `.postapad/<name>`. */
  readonly path: string;
  readonly data: Uint8Array;
}

export interface ShareBundleInput {
  /** `YYYY-MM-DDTHH:MM:SSZ` (UTC); also the ZIP entries' timestamp. */
  readonly created: string;
  /** Informative, e.g. `postapad-web 0.118.0`. No device name, author or secret. */
  readonly generator: string;
  /** Written in this order (the app passes them sorted by id). */
  readonly notes: readonly ShareNoteInput[];
  readonly attachments?: readonly ShareAttachmentInput[];
  readonly vaultFiles?: readonly ShareVaultFileInput[];
  /** Unknown top-level manifest keys to carry over (from an opened bundle). */
  readonly extra?: ShareExtra;
}

export class ShareWriteError extends Error {
  override readonly name = "ShareWriteError";
}

/** DOS date/time words of a `created` stamp, read field by field (UTC, no time zone conversion). */
export function shareDosDateTime(created: string): DosDateTime {
  if (!SHARE_CREATED_PATTERN.test(created))
    throw new ShareWriteError(`created must look like 2026-12-08T10:00:00Z: ${created}`);
  const n = (from: number, to: number): number => Number(created.slice(from, to));
  const year = Math.min(2107, Math.max(1980, n(0, 4)));
  return {
    date: ((year - 1980) << 9) | (n(5, 7) << 5) | n(8, 10),
    time: (n(11, 13) << 11) | (n(14, 16) << 5) | (n(17, 19) >> 1),
  };
}

/** The frontmatter id of note bytes, or `null` when they are not UTF-8 or carry no valid id. */
function noteIdOf(data: Uint8Array): string | null {
  const text = utf8Decode(data);
  return text === null ? null : parseNote(text).id;
}

/** The manifest the bundle for `input` carries (also validates the input; throws `ShareWriteError`). */
export function buildShareManifest(input: ShareBundleInput): ShareManifest {
  shareDosDateTime(input.created);
  const paths = new Set<string>();
  const ids = new Set<string>();
  const checkPath = (path: string, shapeOk: boolean): void => {
    if (isUnsafeSharePath(path)) throw new ShareWriteError(`unsafe path: ${path}`);
    if (!shapeOk) throw new ShareWriteError(`path not allowed here: ${path}`);
    if (paths.has(path)) throw new ShareWriteError(`duplicate path: ${path}`);
    paths.add(path);
  };
  for (const n of input.notes) {
    if (!isUlid(n.id)) throw new ShareWriteError(`not a ULID: ${n.id}`);
    checkPath(n.path, isNoteSharePath(n.path));
    const key = n.id.toUpperCase();
    if (ids.has(key)) throw new ShareWriteError(`duplicate note id: ${n.id}`);
    ids.add(key);
    const own = noteIdOf(n.data);
    if (own === null || !sameUlid(own, n.id))
      throw new ShareWriteError(`the note at ${n.path} does not carry the id ${n.id}`);
  }
  for (const a of input.attachments ?? []) {
    if (!isUlid(a.noteId) || !ids.has(a.noteId.toUpperCase()))
      throw new ShareWriteError(`attachment of a note that is not shared: ${a.path}`);
    checkPath(a.path, isAttachmentSharePath(a.path, a.noteId));
  }
  for (const f of input.vaultFiles ?? []) checkPath(f.path, isVaultFileSharePath(f.path));
  const facts = (data: Uint8Array): { size: number; sha256: string } => ({
    size: data.length,
    sha256: sha256Hex(data),
  });
  return {
    format: SHARE_FORMAT,
    version: SHARE_VERSION,
    created: input.created,
    generator: input.generator,
    notes: input.notes.map((n) => ({ id: n.id, path: n.path, ...facts(n.data) })),
    attachments: (input.attachments ?? []).map((a) => ({
      noteId: a.noteId,
      path: a.path,
      ...facts(a.data),
    })),
    vaultFiles: (input.vaultFiles ?? []).map((f) => ({ path: f.path, ...facts(f.data) })),
    ...(input.extra ? { extra: input.extra } : {}),
  };
}

/**
 * Writes a share bundle: `postapad-share.json`, `README.txt`, the notes, the attachments, then the vault files, in
 * input order, all stamped with `created`. The same input always gives the same bytes. Throws `ShareWriteError`
 * for input a reader would refuse (unsafe or misplaced paths, duplicates, an id that is not the note's own).
 */
export function writeShareBundle(input: ShareBundleInput): Uint8Array {
  const manifest = buildShareManifest(input);
  const entries: ZipEntry[] = [
    { name: SHARE_MANIFEST_PATH, data: utf8Encode(serializeShareManifest(manifest)) },
    { name: SHARE_README_PATH, data: utf8Encode(SHARE_README_TEXT) },
    ...input.notes.map((n) => ({ name: n.path, data: n.data })),
    ...(input.attachments ?? []).map((a) => ({ name: a.path, data: a.data })),
    ...(input.vaultFiles ?? []).map((f) => ({ name: f.path, data: f.data })),
  ];
  return writeZip(entries, shareDosDateTime(input.created));
}

/** One manifest item after verification. `data` is set only for `ok` items. */
export interface ShareItem {
  /** Position in its manifest list. */
  readonly index: number;
  readonly path: string | null;
  readonly verdict: ShareItemVerdict;
  readonly data: Uint8Array | null;
}

export interface ShareNoteItem extends ShareItem {
  readonly id: string | null;
}

export interface ShareAttachmentItem extends ShareItem {
  readonly noteId: string | null;
}

/** An opened bundle with a valid manifest. */
export interface ShareBundle {
  readonly status: "ok";
  readonly kind: "bundle";
  /** Every well-formed entry (refused ones included), unknown keys kept. */
  readonly manifest: ShareManifest;
  readonly notes: readonly ShareNoteItem[];
  readonly attachments: readonly ShareAttachmentItem[];
  readonly vaultFiles: readonly ShareItem[];
  /** ZIP entries no manifest item names (besides the manifest and README.txt); never imported. */
  readonly unlisted: readonly string[];
}

export type ShareOpenResult =
  | { readonly status: "invalid"; readonly error: ShareBundleError; readonly message: string }
  /** A ZIP without a manifest: its files go through the ordinary import. */
  | { readonly status: "ok"; readonly kind: "plain"; readonly files: readonly ZipEntry[] }
  | ShareBundle;

/**
 * Opens a bundle. Container or manifest problems refuse the whole file; a bad item refuses only that item
 * (docs/SHARE.md, "Reading"). Never throws for any input bytes.
 */
export function openShareBundle(bytes: Uint8Array): ShareOpenResult {
  let entries: ZipEntry[];
  try {
    entries = readZip(bytes);
  } catch (e) {
    if (e instanceof ZipError) return { status: "invalid", error: e.code, message: e.message };
    return { status: "invalid", error: "corrupt-zip", message: String(e) };
  }
  const byName = new Map(entries.map((e) => [e.name, e.data]));
  const raw = byName.get(SHARE_MANIFEST_PATH);
  if (raw === undefined) return { status: "ok", kind: "plain", files: entries };
  if (raw.length > SHARE_MANIFEST_MAX_BYTES)
    return {
      status: "invalid",
      error: "manifest-too-large",
      message: "The manifest is larger than 8 MiB.",
    };
  const text = utf8Decode(raw);
  if (text === null)
    return { status: "invalid", error: "invalid-manifest", message: "The manifest is not UTF-8." };
  const parsed = parseShareManifest(text);
  if (!parsed.ok) return { status: "invalid", error: parsed.error, message: parsed.message };

  const seenPaths = new Set<string>();
  /** Checks shared by every list; `shape` is the list's own path rule. */
  const common = (
    entry: { path: string; size: number; sha256: string } | null,
    shape: (path: string) => boolean,
    more: () => ShareItemVerdict | null,
  ): ShareItemVerdict => {
    if (entry === null) return "invalid-entry";
    if (isUnsafeSharePath(entry.path)) return "unsafe-path";
    if (!shape(entry.path)) return "invalid-path";
    if (seenPaths.has(entry.path)) return "duplicate-path";
    seenPaths.add(entry.path);
    const early = more();
    if (early) return early;
    const data = byName.get(entry.path);
    if (data === undefined) return "missing";
    if (data.length !== entry.size) return "size-mismatch";
    if (sha256Hex(data) !== entry.sha256) return "sha256-mismatch";
    return "ok";
  };
  const dataIf = (verdict: ShareItemVerdict, path: string | null): Uint8Array | null =>
    verdict === "ok" && path !== null ? (byName.get(path) ?? null) : null;

  const ids = new Set<string>();
  /** Ids of every well-formed note entry, refused or not: an attachment of one of them is not an orphan. */
  const noteIds = new Set(parsed.manifest.notes.map((n) => n.id.toUpperCase()));
  const notes = parsed.notes.map((it, index): ShareNoteItem => {
    const e = it.entry;
    let verdict = common(e, isNoteSharePath, () => {
      const key = e!.id.toUpperCase();
      if (ids.has(key)) return "duplicate-id";
      ids.add(key);
      return null;
    });
    if (verdict === "ok") {
      const own = noteIdOf(byName.get(e!.path)!);
      if (own === null || !sameUlid(own, e!.id)) verdict = "id-mismatch";
    }
    return { index, path: it.path, id: e?.id ?? null, verdict, data: dataIf(verdict, it.path) };
  });
  const attachments = parsed.attachments.map((it, index): ShareAttachmentItem => {
    const e = it.entry;
    const verdict = common(
      e,
      (p) => isAttachmentSharePath(p, e!.noteId),
      () => (noteIds.has(e!.noteId.toUpperCase()) ? null : "orphan-attachment"),
    );
    return {
      index,
      path: it.path,
      noteId: e?.noteId ?? null,
      verdict,
      data: dataIf(verdict, it.path),
    };
  });
  const vaultFiles = parsed.vaultFiles.map((it, index): ShareItem => {
    const verdict = common(it.entry, isVaultFileSharePath, () => null);
    return { index, path: it.path, verdict, data: dataIf(verdict, it.path) };
  });
  const listed = new Set<string>([SHARE_MANIFEST_PATH, SHARE_README_PATH]);
  for (const it of [...parsed.notes, ...parsed.attachments, ...parsed.vaultFiles])
    if (it.path !== null) listed.add(it.path);
  return {
    status: "ok",
    kind: "bundle",
    manifest: parsed.manifest,
    notes,
    attachments,
    vaultFiles,
    unlisted: entries.map((e) => e.name).filter((n) => !listed.has(n)),
  };
}

/**
 * File name of a bundle: `<stem>.zip` for one note (pass its export file name, e.g. `Plan.md`), else
 * `postapad-share-YYYYMMDD-HHmm.zip` from `created` (UTC).
 */
export function shareBundleFileName(created: string, singleNoteFileName?: string): string {
  if (singleNoteFileName !== undefined) return singleNoteFileName.replace(/\.md$/i, "") + ".zip";
  shareDosDateTime(created);
  const d = created.replace(/[-:]/g, "");
  return `postapad-share-${d.slice(0, 8)}-${d.slice(9, 13)}.zip`;
}
