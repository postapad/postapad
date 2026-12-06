// Vault session state shared by the shell: whether storage is volatile, version-change notice, and the result of the
// startup recovery. Not persisted.
//
// Every tab may write once its notes are loaded. Which window edits which note is decided per note (see
// windows/edit-lock.ts), never for the whole vault. The Web Lock `postapad:vault` only picks the one tab that does the
// once-per-vault work: recovering what an earlier session left in the mirror (a live tab's mirror must not be
// "recovered" by another tab) and the attachment sweep. When that tab goes away the next one takes the lock and recovers.
import { getBackend, refreshAccess, refreshNotes, setWriteCheck, startNotes } from "./store";
import { readPending } from "../storage/save-scheduler";
import { setBackendHooks } from "./backend";
import { getPlatform } from "../platform";
import { recoverNotes, type RecoveryResult } from "./recovery";
import { names } from "../profiles/active";

export const VAULT_LOCK = names().vaultLock;

export interface SessionState {
  /** The notes are loaded: this tab may write (the note it edits is decided by its edit lock). */
  writable: boolean;
  /** This tab holds the vault lock and has done the startup recovery. */
  keeper: boolean;
  /** IndexedDB could not be opened: notes exist in memory only. */
  volatile: boolean;
  /** The database was closed for an upgrade elsewhere: reload. */
  needsReload: boolean;
  /** The database exists but the browser's storage is full, so it could not be opened: read-only, empty list. */
  storageFull: boolean;
  /** An upgrade of the database waits for other Postapad tabs to close. */
  upgradeBlocked: boolean;
  recovery: RecoveryResult | null;
}

let state: SessionState = {
  writable: false,
  keeper: false,
  volatile: false,
  needsReload: false,
  storageFull: false,
  upgradeBlocked: false,
  recovery: null,
};
const listeners = new Set<() => void>();

function set(patch: Partial<SessionState>): void {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
  if ("writable" in patch) refreshAccess();
}
export const getSession = (): SessionState => state;
export function subscribeSession(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export const isVaultWritable = (): boolean => state.writable;
export const dismissRecovery = (): void => set({ recovery: null });

/** The database was left unopened (newer app version, or storage full): never writable, never recovered into. */
let newerDatabase = false;

const never = () => new Promise<void>(() => undefined);

/**
 * Takes the vault lock if free (true). Otherwise (false) this tab waits for it in the background and calls
 * `onLater` once it is granted.
 */
function acquireVaultLock(onLater: () => Promise<void>): Promise<boolean> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return Promise.resolve(true); // no Web Locks: cannot tell, behave as the only tab
  return new Promise<boolean>((resolve) => {
    void locks.request(VAULT_LOCK, { ifAvailable: true }, (lock) => {
      if (lock) {
        resolve(true);
        return never(); // held until the page goes away
      }
      resolve(false);
      return undefined;
    });
  }).then((got) => {
    if (!got) {
      void locks.request(VAULT_LOCK, async () => {
        await onLater();
        return never();
      });
    }
    return got;
  });
}

async function recover(): Promise<void> {
  // Only into storage that keeps what it is given: recovering into the in-memory fallback would take the text out
  // of the mirror and lose it when the tab closes. The entries wait for a start with working storage.
  const b = getBackend();
  if (!b.capabilities.persistent) return;
  // The index was built before this step. The page that left these entries can still land its last write
  // (no change event reaches this tab for it), so every such note is read again once recovery is done.
  const ids = readPending().map((e) => e.id);
  try {
    const r = await recoverNotes(b);
    if (r.restored + r.copies + r.failed > 0) set({ recovery: r });
  } catch (err) {
    console.warn("recovery failed", err);
  } finally {
    if (ids.length > 0) await refreshNotes(ids).catch(() => undefined);
  }
}

/** Lock holder: load, recover, then allow writes (nothing can write while recovery decides). */
async function becomeWriter(): Promise<void> {
  await startNotes();
  // A database of a newer app version: this build must neither recover nor write; the tab waits for a reload.
  if (newerDatabase) return;
  await recover();
  set({ writable: true, keeper: true });
}

/** A tab that waited for the vault lock got it: it does the recovery and the other once-per-vault work now. */
async function becomeKeeper(): Promise<void> {
  if (newerDatabase) return;
  await recover();
  set({ writable: true, keeper: true });
}

function installHooks(): void {
  setBackendHooks({
    onVolatile: () => set({ volatile: true }),
    onVersionChange: () => set({ needsReload: true }),
    onStorageFull: () => {
      newerDatabase = true;
      set({ storageFull: true });
    },
    onUpgradeBlocked: (blocked) => set({ upgradeBlocked: blocked }),
    onNewerVersion: () => {
      newerDatabase = true;
      set({ needsReload: true });
    },
  });
  setWriteCheck(isVaultWritable);
}

/** Startup: lock, open storage, recover leftovers (lock holder only). */
export async function startSession(): Promise<void> {
  installHooks();
  // The desktop app has one storage engine for all its windows (it orders their writes), so no tab lock applies.
  if (getPlatform().desktop) return becomeWriter();
  const holder = await acquireVaultLock(becomeKeeper);
  if (holder) return becomeWriter();
  // Not the keeper: still editable (per note); recovery waits until this tab gets the vault lock.
  await startNotes();
  if (!newerDatabase) set({ writable: true });
}

/**
 * Startup of a note window: it never takes the vault lock (the main window keeps it); it edits only the one note whose
 * lock it holds. Opens storage and loads the notes, but stays read-only until `allowNoteWindowWrites`.
 */
export async function startNoteWindowSession(): Promise<void> {
  installHooks();
  await startNotes();
}

/** The note window holds its note's lock and the main window wrote what it held: editing may begin. */
export function allowNoteWindowWrites(): void {
  if (!newerDatabase) set({ writable: true });
}
