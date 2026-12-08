// Composition of the sync engine for the page: storage, hashing, the cross-window lock, the clock and ids.
import { StorageError, formatDateTime, ulid, type StorageBackend } from "@postapad/core";
import {
  createGitHasher,
  createGitSyncEngine,
  SYNC_LOCK_PREFIX,
  gitSyncFail,
  type Clock,
  type GitSyncEngine,
  type LedgerHeadInfo,
  type RepoTransport,
  type SyncLock,
  type SyncStateStore,
} from "@postapad/git-sync";
import { optionalGlobal } from "../optional-env";
import { desktopVaultJsonText } from "../desktop/git-sync";
import { canWrite, getBackend } from "../notes/store";
import type { SyncBlock } from "./backup";
import { flushAllCompletely } from "../update/check";
import { editLocks } from "../windows/edit-lock-page";
import { noteIdOfLock } from "../windows/route";

const webLock: SyncLock = {
  async runExclusive(name, fn) {
    const locks = optionalGlobal.navigator?.locks;
    // Without the cross-window lock two windows could sync one vault at once: refuse.
    if (!locks)
      throw gitSyncFail("blocked", "This browser cannot keep two windows from syncing at once");
    return locks.request(name, { ifAvailable: true }, async (lock) =>
      lock === null ? "locked" : fn(),
    );
  },
};

/** Waits for the vault's git lock (a sync in another window) and runs `fn` alone; runs it at once when locks are missing. */
export async function withGitLock<T>(vaultId: string, fn: () => Promise<T>): Promise<T> {
  const locks = optionalGlobal.navigator?.locks;
  return locks ? await locks.request(`${SYNC_LOCK_PREFIX}${vaultId}`, fn) : fn();
}

/** Why Sync cannot run here: a read-only tab must not write notes, and a browser without locks must not sync. */
export function syncBlockedReason(): SyncBlock | null {
  if (!optionalGlobal.navigator?.locks) return "no-locks";
  return canWrite() ? null : "read-only";
}

const READS = /^(list|read|get|capabilities)/;
/** The backend, but every call that changes something first asks whether this tab may write (it may lose that mid-sync). */
function guardedBackend(backend: StorageBackend): StorageBackend {
  return new Proxy(backend, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== "function" || typeof prop !== "string" || READS.test(prop)) return v;
      return (...args: unknown[]) => {
        if (!canWrite())
          return Promise.reject(
            new StorageError("unavailable", "notes cannot be changed in this tab now"),
          );
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/**
 * The notes another window edits, read once per sync: their per-note Web Lock is held and this window does not hold it
 * for editing. A note this window gave up ("moved") counts as held elsewhere: waiting for the next sync is always safe.
 */
async function heldNoteIds(): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  const locks = optionalGlobal.navigator?.locks;
  if (!locks?.query) return out;
  const snap = await locks.query();
  for (const l of snap.held ?? []) {
    const id = l.name === undefined ? null : noteIdOfLock(l.name);
    // This window's own text was flushed before the sync.
    if (id !== null && editLocks().state(id) !== "held") out.add(id);
  }
  return out;
}

/** The head of this device's ledger while it is on and has lines; read in the sync's storage view, never throws. */
export async function ledgerHeadOf(storage: StorageBackend): Promise<LedgerHeadInfo | null> {
  if (storage.capabilities.ledger !== true || !storage.ledgerStatus) return null;
  const s = await storage.ledgerStatus();
  return s.enabled && s.ledgerId !== null && s.head !== null
    ? { ledgerId: s.ledgerId, head: s.head }
    : null;
}

const clock: Clock = {
  now: () => Date.now(),
  isoNow: () => formatDateTime(Date.now()),
};

const sha1 = async (data: Uint8Array): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-1", data as BufferSource));

export function createWebSyncEngine(p: {
  readonly vaultId: string;
  readonly transport: RepoTransport;
  readonly state: SyncStateStore;
}): GitSyncEngine {
  const storage = guardedBackend(getBackend());
  const vaultJsonText = desktopVaultJsonText(storage);
  return createGitSyncEngine({
    vaultId: p.vaultId,
    storage,
    transport: p.transport,
    state: p.state,
    hasher: createGitHasher(sha1),
    lock: webLock,
    clock,
    newId: () => ulid(),
    flushSaves: flushAllCompletely,
    heldNoteIds,
    ledgerHead: () => ledgerHeadOf(storage),
    ...(vaultJsonText ? { vaultJsonText } : {}),
  });
}
