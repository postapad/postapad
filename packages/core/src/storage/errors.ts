// Storage errors (docs/STORAGE.md §Errors). Codes are stable strings so other
// implementations (for example a native vault engine) can map to the same set.
// Pure TypeScript: no DOM, Node or Electron APIs.

import type { Rev } from "./types";

export const STORAGE_ERROR_CODES = [
  /** No note, group or attachment with that id / path / name. */
  "not-found",
  /** Create with an id, group or name that is already used (case-insensitive for names). */
  "already-exists",
  /** `expectedRev` differs from the stored rev. `currentRev` is set. */
  "conflict",
  /** The note is in the trash; restore it first. */
  "trashed",
  /** `restore` / `purge` of a note that is not in the trash. */
  "not-trashed",
  /** Malformed id, group path, attachment name or text (e.g. no id on create, lone surrogates). */
  "invalid-input",
  /** `deleteGroup` on a group that still has notes or subgroups. */
  "not-empty",
  /** The stored bytes may not be rewritten (e.g. not valid UTF-8 in a folder vault). */
  "read-only",
  /** The backend lacks the capability for this call. */
  "unsupported",
  /** The storage is full. */
  "quota-exceeded",
  /** The backend is closed or the storage cannot be reached. */
  "unavailable",
] as const;

export type StorageErrorCode = (typeof STORAGE_ERROR_CODES)[number];

export class StorageError extends Error {
  override readonly name = "StorageError";
  readonly code: StorageErrorCode;
  /** For `conflict`: the stored rev (`null` when the note no longer exists). */
  readonly currentRev?: Rev | null;

  constructor(code: StorageErrorCode, message: string, currentRev?: Rev | null) {
    super(message);
    this.code = code;
    if (currentRev !== undefined) this.currentRev = currentRev;
  }
}

/** True when `error` is a `StorageError` (with the given code, if any). */
export function isStorageError(error: unknown, code?: StorageErrorCode): error is StorageError {
  return error instanceof StorageError && (code === undefined || error.code === code);
}
