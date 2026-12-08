// The engine's entry points and what it is given (docs/GIT-SYNC.md section 5). The engine is pure
// TypeScript: hashing, locking, time and ids are injected, so it runs unchanged on web and desktop.

import type { EpochMs, StorageBackend } from "@postapad/core";
import type { LedgerHeadInfo } from "./ledger-anchor";
import type { SyncLockName } from "./layout";
import type { SyncReport } from "./report";
import type { SyncStateStore } from "./state";
import type { GitSha, RepoTransport } from "./transport";

/** Git blob ids: SHA-1 over `blob <byte length>\0` followed by the bytes (web: WebCrypto; desktop renderer: the same). */
export interface GitHasher {
  blobSha(bytes: Uint8Array): Promise<GitSha>;
}

/** Runs `fn` holding the named lock, or resolves `"locked"` at once when another holder has it (Web Locks `ifAvailable`). */
export interface SyncLock {
  runExclusive<T>(name: SyncLockName, fn: () => Promise<T>): Promise<T | "locked">;
}

export interface Clock {
  now(): EpochMs;
  /** `now` in local time as ISO-8601 with offset, second precision (core `formatDateTime`). */
  isoNow(): string;
}

export interface GitSyncDeps {
  readonly vaultId: string;
  readonly storage: StorageBackend;
  readonly transport: RepoTransport;
  readonly state: SyncStateStore;
  readonly hasher: GitHasher;
  readonly lock: SyncLock;
  readonly clock: Clock;
  /** A new upper-case ULID for each `Conflict:` copy. */
  newId(): string;
  /**
   * Desktop only: the text of the vault's own `.postapad/vault.json`, committed by the first push into a repository
   * without one (storage with file names does not let the engine derive it). `null`: no file is pushed.
   */
  vaultJsonText?(): Promise<string | null>;
  /**
   * Web: the ids of notes another window holds the edit lock of, read once at the start of a sync (docs/GIT-SYNC.md
   * section 5.4). The sync plans nothing for them (`apply-held`) and applies them on a later sync. Not set: none held.
   */
  heldNoteIds?(): Promise<ReadonlySet<string>>;
  /**
   * The head of this device's history ledger, when the ledger is on. Each push then carries
   * `.postapad/ledger/<ledgerId>.head` (docs/LEDGER.md 5.2). Not set, or `null`: no head file.
   */
  ledgerHead?(): Promise<LedgerHeadInfo | null>;
  /** Persists every pending editor save; resolves when storage holds them (nothing shown as saved is left out). */
  flushSaves(): Promise<void>;
}

export interface SyncOptions {
  /** Checked between steps; a cancelled sync stops before the next storage call or request and keeps the old base. */
  readonly isCancelled?: () => boolean;
}

/** What the status line shows between syncs. */
export interface PendingStatus {
  /** Local notes and files that differ from the base (not yet pushed). */
  readonly pending: number;
  readonly lastSyncAt: EpochMs | null;
  /** `null`: never synced. */
  readonly base: GitSha | null;
}

export interface GitSyncEngine {
  /** One manual sync (the Sync button). Never throws; failures are in the report. */
  sync(options?: SyncOptions): Promise<SyncReport>;
  /** Local changes since the last sync; reads storage only (no network). */
  pendingChanges(): Promise<PendingStatus>;
}
