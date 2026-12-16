// The single place that decides which StorageBackend the app uses: the vault folder through the desktop shell when
// the page is hosted by it, else IndexedDB (IdbBackend). MemoryBackend stays
// available to tests (startNotes(custom)) and is the last-resort fallback when IndexedDB cannot be opened at all
// (the session then tells the user nothing will be kept), or when the database belongs to a newer app version
// (the session then asks for a reload and keeps the tab read-only).
import { MemoryBackend, type StorageBackend } from "@postapad/core";
import { IdbBackend, NewerDatabaseError, StorageFullError } from "../storage/idb-backend";
import { openDesktopBackend } from "../desktop/backend";
import { logStorage } from "../debug/storage-log";
import { getPlatform } from "../platform";
import { readRemoteChoice } from "../collab/remote-status";

export interface BackendHooks {
  /** IndexedDB could not be opened; notes live in memory only. */
  onVolatile?: () => void;
  /** The database was closed because another tab or a newer app version upgrades it: reload to continue. */
  onVersionChange?: () => void;
  /**
   * The database was already upgraded by a newer app version than this (cached) build: the notes are there but
   * this build must not use them. Reload to continue; the tab must not write.
   */
  onNewerVersion?: () => void;
  /** The database is full to the quota and could not be opened (an upgrade rolled back): notes are safe, unopened. */
  onStorageFull?: () => void;
  /** The upgrade waits for other Postapad tabs to close their connection (`true`), until it goes on (`false`). */
  onUpgradeBlocked?: (blocked: boolean) => void;
}

let hooks: BackendHooks = {};
export function setBackendHooks(next: BackendHooks): void {
  hooks = next;
}

/** The backend of this window, with every operation logged (see debug/storage-log.ts). */
export async function createBackend(): Promise<StorageBackend> {
  const b = await openBackend();
  return b instanceof MemoryBackend ? b : logStorage(b);
}

async function openBackend(): Promise<StorageBackend> {
  // The demo build keeps its notes in memory, filled with sample notes (dropped from a normal build).
  if (import.meta.env.VITE_DEMO === "1")
    return (await import("../demo/backend")).createDemoBackend();
  const desktop = getPlatform().desktop;
  if (desktop) {
    // The desktop app keeps notes in the vault folder, through the storage engine of the shell. When the vault cannot
    // be opened there is no fallback store (notes made in memory would vanish): the start fails and the app shows the
    // vault screen (main.tsx).
    return openDesktopBackend(desktop);
  }
  // A tab that chose a vault on a Postapad server runs on it (loaded only then). A vault that cannot be opened is
  // reported through the remote status and the tab goes on with its local notes.
  if (readRemoteChoice()) {
    const remote = await (await import("../collab/remote-open")).openChosenRemote();
    if (remote) return remote;
  }
  try {
    const db = await IdbBackend.open({
      onVersionChange: () => hooks.onVersionChange?.(),
      onBlocked: () => hooks.onUpgradeBlocked?.(true),
    });
    hooks.onUpgradeBlocked?.(false);
    return db;
  } catch (err) {
    hooks.onUpgradeBlocked?.(false);
    if (err instanceof NewerDatabaseError) {
      console.warn("The notes database belongs to a newer app version; reload", err);
      hooks.onNewerVersion?.();
    } else if (err instanceof StorageFullError) {
      console.warn("The browser storage is full; the notes database cannot be opened", err);
      hooks.onStorageFull?.();
    } else {
      console.warn("IndexedDB is unavailable; notes will not be kept", err);
      hooks.onVolatile?.();
    }
    return new MemoryBackend();
  }
}
