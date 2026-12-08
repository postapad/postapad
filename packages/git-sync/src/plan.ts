// Planning types: the three-way decision per note or path, the local applies of a pull and the
// commit of a push (docs/GIT-SYNC.md sections 5 and 7).

import type { Rev, VaultFileName } from "@postapad/core";
import type { SyncReportItem } from "./report";
import type { GitFileMode, GitSha, TreeChange } from "./transport";

/** Rows of the merge table (docs/GIT-SYNC.md section 7). Every row has at least one fixture scenario. */
export const MERGE_ROWS = [
  "one-side",
  "note-both-changed",
  "note-conflict",
  "conflict-resolution",
  "attachment-both-changed",
  "labels-both-changed",
  "skill-files",
  "edit-vs-trash",
  "edit-vs-purge",
  "remote-purge-of-local-trash",
  "remote-purge-of-live-note",
  "moved-both",
  "duplicate-id",
  "unrepresentable-remote",
  "large-file",
] as const;

export type MergeRow = (typeof MERGE_ROWS)[number];

/** Input of the line-based three-way merge. Texts are exact (no line-ending normalization). */
export interface Diff3Input {
  readonly base: string;
  readonly local: string;
  readonly remote: string;
}

/**
 * Result of merging one note text. `clean` is accepted only when `text` has valid frontmatter with the
 * note's id; the merge function itself reports `frontmatter` when it does not.
 */
export type MergeResult =
  | { readonly kind: "clean"; readonly text: string }
  | { readonly kind: "conflict"; readonly reason: "overlap" | "frontmatter" };

/** A note's state on one side, as the planner sees it. */
export interface NoteSide {
  readonly noteId: string;
  /** Repo path of the note file (in the trash: `.postapad/trash/notes/<ID>/<file name>`). */
  readonly path: string;
  readonly sha: GitSha;
  readonly group: string;
  readonly trashed: boolean;
  /** Local side only: the storage rev the plan was made from (`expectedRev` of the apply). */
  readonly rev?: Rev;
}

/** A non-note file's state on one side. */
export interface FileSide {
  readonly path: string;
  readonly sha: GitSha;
  readonly mode: GitFileMode;
  readonly size: number;
}

/**
 * One local change of a pull, applied through `StorageBackend` in plan order, each awaited before the
 * next. Note texts are exact bytes from the remote or the merge.
 */
export type LocalApply =
  | {
      readonly op: "create";
      readonly noteId: string;
      readonly text: string;
      readonly group: string;
    }
  | {
      readonly op: "write";
      readonly noteId: string;
      readonly text: string;
      readonly expectedRev: Rev;
      /** Save a local revision (reason `auto`) of the current text first. */
      readonly saveRevision: boolean;
    }
  | {
      readonly op: "move";
      readonly noteId: string;
      readonly group: string;
      readonly expectedRev: Rev;
    }
  | { readonly op: "trash"; readonly noteId: string; readonly expectedRev: Rev }
  | { readonly op: "restore"; readonly noteId: string; readonly expectedRev: Rev }
  | { readonly op: "purge"; readonly noteId: string; readonly expectedRev: Rev }
  | {
      readonly op: "putBlob";
      readonly noteId: string;
      readonly name: string;
      /** Remote blob to download. */
      readonly sha: GitSha;
      /** Media type from the remote `.postapad/blobs/<ID>.json`, `""` when it has none. */
      readonly type: string;
    }
  | {
      /** Keeps the local bytes of attachment `from` under the conflict name `name`. */
      readonly op: "copyBlob";
      readonly noteId: string;
      readonly from: string;
      readonly name: string;
      readonly type: string;
    }
  | { readonly op: "trashBlob"; readonly noteId: string; readonly name: string }
  | { readonly op: "restoreBlob"; readonly noteId: string; readonly name: string }
  | {
      readonly op: "writeVaultFile";
      readonly name: VaultFileName;
      readonly text: string;
      /** `null`: the file must not exist yet. */
      readonly expectedRev: Rev | null;
      /**
       * A conflict copy of a skill file names the file it protects: when this write is skipped, so is the
       * overwrite of that file, so the local text is never replaced without its copy.
       */
      readonly guard?: VaultFileName;
    }
  | {
      /** A skill file deleted on the remote: moved to the vault's trash, never deleted. */
      readonly op: "trashVaultFile";
      readonly name: VaultFileName;
      readonly expectedRev: Rev;
    };

/** The local half of a sync round. */
export interface PullPlan {
  /** Remote commit the plan was made against. */
  readonly remoteHead: GitSha | null;
  readonly applies: readonly LocalApply[];
}

/** A local file left out of the commit. */
export interface SkippedFile {
  readonly path: string;
  readonly size: number;
  readonly reason: "too-large";
}

/** The remote half of a sync round: one commit on top of the remote head. */
export interface PushPlan {
  /** The commit's parent and the `expected` of the ref update; `null` for an empty repo. */
  readonly parent: GitSha | null;
  /** Tree the changes apply to (the parent's tree), `null` for an empty repo. */
  readonly baseTree: GitSha | null;
  /** Changes in path order (UTF-16 code unit order), split into requests by the push. */
  readonly changes: readonly TreeChange[];
  readonly skipped: readonly SkippedFile[];
  /** The save time, ISO-8601 with offset (for example `2026-12-06T14:03:22+09:00`). Nothing else. */
  readonly message: string;
}

/** Everything one round decided. `push` is `null` when the local side has nothing the remote lacks. */
export interface SyncPlan {
  readonly pull: PullPlan;
  readonly push: PushPlan | null;
  readonly items: readonly SyncReportItem[];
}
