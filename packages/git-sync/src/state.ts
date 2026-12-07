// Device-local sync state of one vault (docs/GIT-SYNC.md section 4). Never committed, never exported.
// Web: a record in the profile's app-meta IndexedDB. Desktop: a JSON file in the app's user data folder.

import type { EpochMs } from "@postapad/core";
import type { AuthProviderId } from "./auth";
import type { GitFileMode, GitSha, RepoTarget, RepoVisibility } from "./transport";

/** The last commit this device synced: the merge base of the next sync. */
export interface SyncBase {
  readonly commit: GitSha;
  readonly tree: GitSha;
  /** When the sync that reached this commit finished. */
  readonly syncedAt: EpochMs;
  /**
   * Notes whose base-index entries were kept from an older base because another window was editing them (`apply-held`).
   * While set, the remote view is read from the tree, not taken from the index (which lags for these notes).
   */
  readonly held?: readonly string[];
}

/** How the last sync ended, for the status line. */
export interface LastSync {
  readonly at: EpochMs;
  readonly outcome: SyncOutcomeSummary;
  /** Commit the branch pointed at after the sync. */
  readonly head: GitSha | null;
}

/** Short outcome kept in the state (the full report lives in memory only). */
export type SyncOutcomeSummary = "ok" | "conflicts" | "failed";

export interface SyncState {
  /** State format version. */
  readonly v: 1;
  /** The vault this state belongs to (web: the vault id; desktop: `vault.json` id, together with the vault path). */
  readonly vaultId: string;
  readonly repo: RepoTarget;
  readonly auth: AuthProviderId;
  /** When the vault was connected to this repo (the history view's "earlier history" line). */
  readonly connectedAt: EpochMs;
  /** Device label used in attachment conflict names (`<name> (conflict <label>)<.ext>`). */
  readonly deviceLabel: string;
  /** `null` until the first sync finished; the first push then writes `.gitignore` when the repo has none. */
  readonly base: SyncBase | null;
  /** Visibility seen at the last check. */
  readonly visibility: RepoVisibility | null;
  /** The user dismissed the public-repo bar for this visibility; reset when the visibility changes. */
  readonly publicBarDismissed: boolean;
  /** `push-only` while live sync owns the vault (git is then a backup). */
  readonly mode: SyncMode;
  readonly lastSync: LastSync | null;
  /** Repo paths this device left out of its commits for size (`.postapad/git-skipped.json` entries it owns). */
  readonly skippedPaths: readonly string[];
  /**
   * Unresolved conflicts: `Conflict:` copy note id to the id of the note it was copied from. Added by a sync that makes
   * a copy; the app removes a pair when the user resolves it. Absent in state written before this field existed.
   */
  readonly conflicts?: Readonly<Record<string, string>>;
}

/** `two-way`: pull, merge and push. `push-only`: backup; remote changes are never applied locally. */
export type SyncMode = "two-way" | "push-only";

/** One file of the base tree, with the note id when the file is a note (so notes are matched by id, not path). */
export interface BaseIndexEntry {
  readonly path: string;
  readonly sha: GitSha;
  readonly mode: GitFileMode;
  readonly size: number;
  /** Note id for `.md` files that are notes (live or in the trash), else `null`. */
  readonly noteId: string | null;
  /** Display title of a live note (kept so a note's path is reused while its title is unchanged); else `null`. */
  readonly title: string | null;
}

/** The base tree, indexed once per base commit so a sync does not re-parse unchanged notes. */
export interface BaseIndex {
  readonly commit: GitSha;
  readonly entries: readonly BaseIndexEntry[];
}

/** Git blob id of a local file, cached by what makes it change (a note's rev, a blob's size and time). */
export interface BlobIdCacheEntry {
  /** `note:<ID>:<rev>`, `vault:<name>:<rev>`, `blob:<ID>:<name>:<size>:<modifiedAt>`. */
  readonly key: string;
  readonly sha: GitSha;
}

/**
 * Persistence of the sync state. Writes are ordered by await; `saveBaseIndex` for a commit resolves
 * before `save` stores a state whose `base.commit` is that commit, so a stored base always has an index.
 */
export interface SyncStateStore {
  load(vaultId: string): Promise<SyncState | null>;
  save(state: SyncState): Promise<void>;
  /**
   * Read-modify-write on a fresh copy of the state: `change` receives what is stored now (`null` when there is none)
   * and returns the new state, or `null` to leave it alone. Resolves with the state stored afterwards. Every change
   * after the first `save` goes through here, so a writer never overwrites a field another writer changed. Callers run
   * it inside the vault's sync lock.
   */
  update(
    vaultId: string,
    change: (current: SyncState | null) => SyncState | null,
  ): Promise<SyncState | null>;
  loadBaseIndex(vaultId: string, commit: GitSha): Promise<BaseIndex | null>;
  saveBaseIndex(vaultId: string, index: BaseIndex): Promise<void>;
  getBlobIds(vaultId: string, keys: readonly string[]): Promise<ReadonlyMap<string, GitSha>>;
  putBlobIds(vaultId: string, entries: readonly BlobIdCacheEntry[]): Promise<void>;
  /** Disconnect: removes the state, the base index and the blob id cache of the vault. */
  clear(vaultId: string): Promise<void>;
}
