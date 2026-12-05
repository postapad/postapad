// Sweeps attachment files in OPFS that no `blobs` row refers to (for example left behind by a crash between the
// file write and the IndexedDB commit). Rows of trashed notes stay in `blobs`, so their files count as referenced.
//
// Safety rules (nothing a note might need is lost):
//  - only files whose name has the shape the backend itself generates are candidates;
//  - only files in the folder of a note that exists (in or out of the trash): a folder without a note is either a
//    purge interrupted before its files went, or a database that was reset while OPFS survived. In the second case
//    the files are the only copy left, so they are never swept;
//  - the references are read AFTER the files were listed, so a file written in between is never judged against an
//    older snapshot;
//  - a file must be older than the grace period (default 24 h), which covers writes that have not committed their
//    row yet; a file dated in the future, or without a date, counts as young;
//  - a swept file is not deleted but moved to a quarantine folder. A file there that a row refers to again is put
//    back (here, and on the next read of that attachment); one that stays unreferenced is deleted after a further
//    7 days. A quarantine time in the future (clock set back) keeps it;
//  - a failure on one file never stops the others or throws; a failed listing or reference read throws before
//    anything was moved.

import type { FileBlobEntry, FileBlobStore, QuarantinedEntry } from "./blob-store";

export const DEFAULT_GRACE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_QUARANTINE_MS = 7 * 24 * 60 * 60 * 1000;
/** File names `IdbBackend.putBlob` generates: `<base36 time>-<base36 random>.bin`. */
const GENERATED_NAME = /^[a-z0-9]+-[a-z0-9]+\.bin$/;

export interface SweepOptions {
  /** Files younger than this are kept even when unreferenced. */
  readonly graceMs?: number;
  /** Quarantined files are deleted this long after they were quarantined. */
  readonly quarantineMs?: number;
}

export interface SweepResult {
  /** Files found in note folders and in the quarantine. */
  scanned: number;
  /** Unreferenced old files moved to the quarantine. */
  quarantined: number;
  quarantinedBytes: number;
  /** Quarantined files a row refers to again, moved back. */
  restored: number;
  /** Quarantined files deleted for good. */
  removed: number;
  removedBytes: number;
  /** Files left where they were. */
  kept: number;
}

export interface SweepReferences {
  /** `<note id>/<file>` of every attachment file a row refers to. */
  readonly files: ReadonlySet<string>;
  /** Id of every note in the database, in or out of the trash. */
  readonly notes: ReadonlySet<string>;
}

export interface SweepDeps extends SweepOptions {
  readonly files: Pick<
    FileBlobStore,
    "list" | "quarantine" | "listQuarantined" | "restoreQuarantined" | "removeQuarantined"
  >;
  readonly now: number;
  readReferences(): Promise<SweepReferences>;
}

export async function sweepOrphanFiles(deps: SweepDeps): Promise<SweepResult> {
  const grace = deps.graceMs ?? DEFAULT_GRACE_MS;
  const hold = deps.quarantineMs ?? DEFAULT_QUARANTINE_MS;
  const now = deps.now;
  const result: SweepResult = {
    scanned: 0,
    quarantined: 0,
    quarantinedBytes: 0,
    restored: 0,
    removed: 0,
    removedBytes: 0,
    kept: 0,
  };
  const listed: FileBlobEntry[] = await deps.files.list();
  const held: QuarantinedEntry[] = await deps.files.listQuarantined();
  result.scanned = listed.length + held.length;
  const refs = await deps.readReferences();

  for (const entry of listed) {
    const candidate =
      GENERATED_NAME.test(entry.file) &&
      refs.notes.has(entry.noteId) &&
      !refs.files.has(`${entry.noteId}/${entry.file}`) &&
      entry.modifiedAt > 0 &&
      entry.modifiedAt <= now &&
      now - entry.modifiedAt >= grace;
    if (!candidate) {
      result.kept++;
      continue;
    }
    try {
      await deps.files.quarantine(entry.noteId, entry.file, now);
      result.quarantined++;
      result.quarantinedBytes += entry.size;
    } catch {
      result.kept++;
    }
  }

  for (const entry of held) {
    try {
      if (refs.files.has(`${entry.noteId}/${entry.file}`)) {
        if (await deps.files.restoreQuarantined(entry.noteId, entry.file)) result.restored++;
        else result.kept++;
        continue;
      }
      const at = entry.quarantinedAt;
      if (at > 0 && at <= now && now - at >= hold) {
        await deps.files.removeQuarantined(entry.noteId, entry.file, at);
        result.removed++;
        result.removedBytes += entry.size;
        continue;
      }
      result.kept++;
    } catch {
      result.kept++;
    }
  }
  return result;
}
