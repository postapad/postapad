// The single place that decides which StorageBackend the app uses: IndexedDB (IdbBackend). MemoryBackend stays
// available to tests (startNotes(custom)) and is the last-resort fallback when IndexedDB cannot be opened at all
// (the session then tells the user nothing will be kept), or when the database belongs to a newer app version
// (the session then asks for a reload and keeps the tab read-only).
import { MemoryBackend, type StorageBackend } from "@postapad/core";
import { IdbBackend, NewerDatabaseError } from "../storage/idb-backend";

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
}

let hooks: BackendHooks = {};
export function setBackendHooks(next: BackendHooks): void {
  hooks = next;
}

export async function createBackend(): Promise<StorageBackend> {
  try {
    return await IdbBackend.open({ onVersionChange: () => hooks.onVersionChange?.() });
  } catch (err) {
    if (err instanceof NewerDatabaseError) {
      console.warn("The notes database belongs to a newer app version; reload", err);
      hooks.onNewerVersion?.();
    } else {
      console.warn("IndexedDB is unavailable; notes will not be kept", err);
      hooks.onVolatile?.();
    }
    return new MemoryBackend();
  }
}
