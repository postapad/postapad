// Sweeps attachment files in OPFS that no `blobs` row refers to (for example left behind by a crash between the
// file write and the IndexedDB commit). Rows of trashed notes stay in `blobs`, so their files count as referenced.
//
// Safety rules (nothing a note might need is ever removed):
//  - only files whose name has the shape the backend itself generates are candidates;
//  - the references are read AFTER the files were listed, so a file written in between is never judged
//    against an older snapshot;
//  - a file must be older than the grace period (default 24 h), which covers writes in other tabs that have not
//    committed their row yet; a file dated in the future counts as young;
//  - a failure on one file never stops the others or throws.

import type { FileBlobEntry, FileBlobStore } from "./blob-store";

export const DEFAULT_GRACE_MS = 24 * 60 * 60 * 1000;
/** File names `IdbBackend.putBlob` generates: `<base36 time>-<base36 random>.bin`. */
const GENERATED_NAME = /^[a-z0-9]+-[a-z0-9]+\.bin$/;

export interface SweepOptions {
  /** Files younger than this are kept even when unreferenced. */
  readonly graceMs?: number;
}

export interface SweepResult {
  /** Files found in OPFS. */
  scanned: number;
  removed: number;
  removedBytes: number;
  /** Files left alone (referenced, young, or not named like a generated file). */
  kept: number;
}

export interface SweepDeps extends SweepOptions {
  readonly files: Pick<FileBlobStore, "list" | "remove">;
  readonly now: number;
  /** `<note id>/<file>` of every attachment file a row refers to. */
  readReferences(): Promise<ReadonlySet<string>>;
}

export async function sweepOrphanFiles(deps: SweepDeps): Promise<SweepResult> {
  const grace = deps.graceMs ?? DEFAULT_GRACE_MS;
  const result: SweepResult = { scanned: 0, removed: 0, removedBytes: 0, kept: 0 };
  const listed: FileBlobEntry[] = await deps.files.list();
  result.scanned = listed.length;
  const refs = await deps.readReferences();
  for (const entry of listed) {
    const age = deps.now - entry.modifiedAt;
    const candidate =
      GENERATED_NAME.test(entry.file) &&
      !refs.has(`${entry.noteId}/${entry.file}`) &&
      entry.modifiedAt > 0 &&
      age >= grace;
    if (!candidate) {
      result.kept++;
      continue;
    }
    try {
      await deps.files.remove(entry.noteId, entry.file);
      result.removed++;
      result.removedBytes += entry.size;
    } catch {
      result.kept++;
    }
  }
  return result;
}
