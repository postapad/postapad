// The sync report (docs/GIT-SYNC.md sections 5 and 7). Shown after a sync; kept in memory only.

import type { EpochMs } from "@postapad/core";
import type { GitSyncErrorInfo } from "./errors";
import type { GitSha } from "./transport";

/** Every kind of report item. The fixture corpus uses exactly these strings. */
export const SYNC_REPORT_KINDS = [
  /** Note text changed on both sides and merged line by line. */
  "merged",
  /** Note text could not be merged: the remote version stays at the id, the local one became a `Conflict:` note. */
  "conflict-copy",
  /** Edited on one side, trashed on the other: the edit won and the note stays live. */
  "edit-kept-over-trash",
  /** Edited on one side, purged on the other: the edit won and the note was added again. */
  "edit-kept-over-purge",
  /** A skill file deleted on the remote was moved to the local trash (restorable from the AI skills dialog). */
  "trash-applied",
  /** A remote purge of a note that was in the local trash, unchanged, was applied locally. */
  "purge-applied",
  /** A remote purge of a note that is live locally was not applied; the note is pushed again. */
  "purge-skipped-live",
  /** An attachment changed on both sides: the remote one stays, the local one was kept under a conflict name. */
  "attachment-conflict-copy",
  /** `labels.json` changed on both sides and could not be merged: the remote file stays; `text` holds the local one. */
  "labels-conflict",
  /** A note was moved or renamed on both sides: the remote path won. */
  "moved-both",
  /** Two files carry the same note id: one is the note, the other is left untouched as a foreign file. */
  "duplicate-id",
  /** A remote file the app does not manage was left in the tree untouched. */
  "untouched-remote",
  /** A file over the size limit was not committed (`size` set). */
  "large-file-skipped",
  /** A committed file is over the warning size (`size` set). */
  "large-file-warning",
  /** A local write met a newer local state (`conflict`); the note is re-planned in the next sync. */
  "apply-retry",
  /** Another window is editing the note: the remote change was not applied and waits for a later sync. */
  "apply-held",
] as const;

export type SyncReportKind = (typeof SYNC_REPORT_KINDS)[number];

export interface SyncReportItem {
  readonly kind: SyncReportKind;
  /** The note concerned (for attachments: the owning note). */
  readonly noteId?: string;
  /** The repo path concerned. */
  readonly path?: string;
  /** A second path: the conflict copy, the kept duplicate, the losing move target. */
  readonly otherPath?: string;
  /** Id of a note created by the sync (the `Conflict:` copy). */
  readonly newNoteId?: string;
  /** File size in bytes (large-file items). */
  readonly size?: number;
  /** The local `labels.json` text that lost a conflict; device-local, shown with a copy button. */
  readonly text?: string;
}

/**
 * `up-to-date`: nothing to pull or push. `synced`: pulled and/or pushed. `remote-moved`: the branch kept
 * moving for `MAX_SYNC_ROUNDS` rounds. `failed`: see `error`. `locked`: another window or tab is syncing.
 */
export type SyncOutcome =
  "up-to-date" | "synced" | "remote-moved" | "failed" | "locked" | "cancelled";

export interface SyncReport {
  readonly vaultId: string;
  readonly startedAt: EpochMs;
  readonly finishedAt: EpochMs;
  readonly outcome: SyncOutcome;
  /** Fetch-plan-apply-push rounds run (1 unless the branch moved). */
  readonly rounds: number;
  /** Commit pushed by this sync, or `null`. */
  readonly pushed: GitSha | null;
  /** Remote head after the sync (the new base on success). */
  readonly head: GitSha | null;
  /** Notes and files changed locally by the pull. */
  readonly pulledCount: number;
  /** Paths changed in the pushed commit. */
  readonly pushedCount: number;
  readonly items: readonly SyncReportItem[];
  readonly error?: GitSyncErrorInfo;
}
