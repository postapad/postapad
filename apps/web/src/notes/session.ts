// Vault session state shared by the shell: which tab may write (Web Lock `postapad:vault`), whether storage is
// volatile, version-change notice, and the result of the startup recovery. Not persisted.
import { startNotes, getBackend } from "./store";
import { setBackendHooks } from "./backend";
import { recoverNotes, type RecoveryResult } from "./recovery";

export const VAULT_LOCK = "postapad:vault";

export interface SessionState {
  /** This tab owns the vault lock and may write. Another tab holding it makes this one read-only. */
  writable: boolean;
  /** IndexedDB could not be opened: notes exist in memory only. */
  volatile: boolean;
  /** The database was closed for an upgrade elsewhere: reload. */
  needsReload: boolean;
  recovery: RecoveryResult | null;
}

let state: SessionState = { writable: true, volatile: false, needsReload: false, recovery: null };
const listeners = new Set<() => void>();

function set(patch: Partial<SessionState>): void {
  state = { ...state, ...patch };
  listeners.forEach((fn) => fn());
}
export const getSession = (): SessionState => state;
export function subscribeSession(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export const isVaultWritable = (): boolean => state.writable;
export const dismissRecovery = (): void => set({ recovery: null });

const never = () => new Promise<void>(() => undefined);

/** Takes the vault lock if free (true). Otherwise this tab is read-only until the holder goes away. */
function acquireVaultLock(onLater: () => void): Promise<boolean> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks) return Promise.resolve(true); // no Web Locks: cannot tell, behave as the only tab
  return new Promise((resolve) => {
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
      set({ writable: false });
      void locks.request(VAULT_LOCK, () => {
        set({ writable: true });
        onLater();
        return never();
      });
    }
    return got as boolean;
  });
}

async function recover(): Promise<void> {
  try {
    const r = await recoverNotes(getBackend());
    if (r.restored + r.copies + r.failed > 0) set({ recovery: r });
  } catch (err) {
    console.warn("recovery failed", err);
  }
}

/** Startup: lock, open storage, recover leftovers (lock holder only). */
export async function startSession(): Promise<void> {
  setBackendHooks({
    onVolatile: () => set({ volatile: true }),
    onVersionChange: () => set({ needsReload: true }),
  });
  const holder = await acquireVaultLock(() => void startNotes().then(recover));
  await startNotes();
  if (holder) await recover();
}
