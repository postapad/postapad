// Vault session state shared by the shell: whether storage is volatile, version-change notice, and the result of the
// startup recovery. Not persisted.
//
// Every tab may write once its notes are loaded. Which window edits which note is decided per note (see
// windows/edit-lock.ts), never for the whole vault. The Web Lock `postapad:vault` only picks the one tab that does the
// once-per-vault work: recovering what pages that are gone left in the pending mirror, and the attachment sweep.
// Every page has its own mirror entries and a writer lock it holds while it lives (storage/writer-liveness.ts), so
// recovery touches only entries of pages that are gone, takes the gone page's lock while it does (no other tab
// recovers the same entries), and writes in place only while no window edits the note (else it saves a copy). That
// makes recovery safe while other tabs edit, so they need not wait for it. The keeper also recovers the entries of a
// page as soon as that page goes away. When the keeper goes away the next tab takes the lock and recovers.
import { getBackend, refreshAccess, refreshNotes, setWriteCheck, startNotes } from "./store";
import { parsePendingKey, readPending, type WriterClaim } from "../storage/save-scheduler";
import {
  claimGoneWriter,
  heldOnlyHere,
  whenWriterGone,
  WRITER_ID,
} from "../storage/writer-liveness";
import { editLocks } from "../windows/edit-lock-page";
import { noteLockName } from "../windows/route";
import { optionalGlobal } from "../optional-env";
import { setBackendHooks } from "./backend";
import { getPlatform } from "../platform";
import { recoverNotes, type RecoveryResult } from "./recovery";
import { names } from "../profiles/active";
import { remoteBlocksWrites, subscribeRemoteStatus } from "../collab/remote-status";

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

/**
 * Runs `write` while no window edits the note, else returns false (the text then becomes a copy, never written under
 * another window's editor). In place when the note's edit lock is free (held for the write), when this page holds
 * it with nothing of its own for the note yet (at startup its editor is read-only until recovery is done; later it
 * has typed nothing since it took the note, or is just taking it back, and it reads the recovered text when
 * recovery refreshes the note), or when the window that edits the note says it has typed nothing yet (it reloads the
 * recovered text when the change reaches it; a key it types before that gets a conflict, never an overwrite). The lock
 * manager's state decides every attempt. Only the question to the editing window is bounded by a timer
 * (HANDOVER_TIMING.idleAskMs): an editing window that does not answer in time gets the safe result, a copy.
 */
export async function whileFree(noteId: string, writeNow: () => Promise<void>): Promise<boolean> {
  // A take over that asks for the note meanwhile is answered "busy" and waits for the write (it never steals under it).
  const write = (): Promise<void> => editLocks().busyWhile(noteId, writeNow);
  const locks = (optionalGlobal.navigator as { locks?: LockManager } | undefined)?.locks;
  const unchangedHere = (): boolean =>
    !editLocks().holds(noteId) || !state.writable || editLocks().holdsUnchanged(noteId);
  if (!locks || (editLocks().holds(noteId) && unchangedHere())) {
    await write();
    return true;
  }
  const name = noteLockName(noteId);
  for (let attempt = 0; attempt < 3; attempt++) {
    const done = await locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return false;
      await editLocks().whileHeldFor(noteId, write); // this window holds the note now: it answers take overs
      return true;
    });
    if (done) return true;
    if (await heldOnlyHere(name)) {
      // This page holds it or is taking it back (a page that went away left it free a moment ago).
      if (!unchangedHere()) return false;
      await write();
      return true;
    }
    if ((await locks.query()).held?.some((h) => h.name === name)) {
      // Another window holds the note. If it has typed nothing and writes nothing, its text is the stored text and
      // the leftover text goes in place (its editor then reads it); the rev guard still decides every write.
      if (await editLocks().askIdle(noteId)) {
        await write();
        return true;
      }
      return false;
    }
    // Freed between the two looks: ask again.
  }
  return false;
}

async function recover(claim: WriterClaim = claimGoneWriter): Promise<void> {
  // Only into storage that keeps what it is given: recovering into the in-memory fallback would take the text out
  // of the mirror and lose it when the tab closes. The entries wait for a start with working storage.
  const b = getBackend();
  if (!b.capabilities.persistent) return;
  // The index was built before this step. The page that left these entries can still land its last write
  // (no change event reaches this tab for it), so every such note is read again once recovery is done.
  const ids = readPending().map((e) => e.id);
  try {
    const r = await recoverNotes(b, undefined, { claim, whileFree });
    if (r.restored + r.copies + r.failed > 0) set({ recovery: r });
    r.live.forEach(watchWriter);
  } catch (err) {
    console.warn("recovery failed", err);
  } finally {
    if (ids.length > 0) await refreshNotes(ids).catch(() => undefined);
  }
}

/** Pages whose end the keeper waits for, to recover their entries then. */
const watched = new Set<string>();
function watchWriter(writer: string): void {
  if (watched.has(writer) || writer === WRITER_ID) return;
  watched.add(writer);
  // Holding the gone page's lock while recovering: only its entries, and no other tab does the same.
  void whenWriterGone(writer, () =>
    recover(async (w, run) => {
      if (w !== writer) return false;
      await run();
      return true;
    }),
  ).finally(() => watched.delete(writer));
}

/** The keeper follows new mirror entries of other pages (written after its own recovery). */
function followMirror(): void {
  optionalGlobal.addEventListener?.("storage", (ev: StorageEvent) => {
    const k = ev.key === null ? null : parsePendingKey(ev.key);
    if (k?.writer !== undefined && ev.newValue !== null) watchWriter(k.writer);
  });
}

/** Lock holder: load, recover, then allow writes (nothing can write while recovery decides). */
async function becomeWriter(): Promise<void> {
  await startNotes();
  // A database of a newer app version: this build must neither recover nor write; the tab waits for a reload.
  if (newerDatabase) return;
  await recover();
  set({ writable: true, keeper: true });
  followMirror();
}

/** A tab that waited for the vault lock got it: it does the recovery and the other once-per-vault work now. */
async function becomeKeeper(): Promise<void> {
  if (newerDatabase) return;
  await recover();
  set({ writable: true, keeper: true });
  followMirror();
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
  // A remote vault is also closed to writes while it is read-only for this device or the server cannot be reached.
  setWriteCheck(() => isVaultWritable() && !remoteBlocksWrites());
  subscribeRemoteStatus(refreshAccess);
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
