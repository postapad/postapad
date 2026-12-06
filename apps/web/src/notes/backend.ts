// The single place that decides which StorageBackend the app uses: the vault folder through the desktop shell when
// the page is hosted by it, else IndexedDB (IdbBackend). MemoryBackend stays
// available to tests (startNotes(custom)) and is the last-resort fallback when IndexedDB cannot be opened at all
// (the session then tells the user nothing will be kept), or when the database belongs to a newer app version
// (the session then asks for a reload and keeps the tab read-only).
import { MemoryBackend, type StorageBackend } from "@postapad/core";
import { IdbBackend, NewerDatabaseError, StorageFullError } from "../storage/idb-backend";
import { openDesktopBackend } from "../desktop/backend";
import { getPlatform } from "../platform";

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

export async function createBackend(): Promise<StorageBackend> {
  const desktop = getPlatform().desktop;
  if (desktop) {
    // The desktop app keeps notes in the vault folder, through the storage engine of the shell.
    try {
      return await openDesktopBackend(desktop);
    } catch (err) {
      console.warn("The vault could not be opened; notes will not be kept", err);
      hooks.onVolatile?.();
      return new MemoryBackend();
    }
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
