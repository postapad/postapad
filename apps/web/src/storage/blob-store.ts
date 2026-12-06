// Attachment bytes in the browser's origin-private file system (OPFS), with the
// IndexedDB ArrayBuffer fallback living in `idb-backend.ts` (blob rows without a file).
// Layout: <root>/<database name>/<note id>/<file>. File names are chosen by the
// backend (unique per write), never taken from the user, so they are always safe.
// Files the orphan sweep takes out wait in <root>/<database name>/postapad-trash/<note id>/<time>.<file>
// before they are deleted (see blob-sweep.ts); note ids are ULIDs, so that folder is never a note folder.

import { StorageError } from "@postapad/core";

export interface FileBlobStore {
  /** Writes `bytes` to `<note id>/<file>`. Rejects when OPFS cannot do it. */
  write(noteId: string, file: string, bytes: Uint8Array): Promise<void>;
  /** Bytes of the file, or `null` when it does not exist. */
  read(noteId: string, file: string): Promise<Uint8Array | null>;
  /** Removes one file; a missing file is fine. */
  remove(noteId: string, file: string): Promise<void>;
  /** Removes a note's whole directory; a missing directory is fine. */
  removeNote(noteId: string): Promise<void>;
  /** Every file under every note directory (not the quarantine), with its size and last-modified time. */
  list(): Promise<FileBlobEntry[]>;
  /**
   * Moves `<note id>/<file>` into the quarantine folder, stamped with `at`. Rejects when it could not; the file
   * then stays where it was (a copy may be left in the quarantine, never a lost file).
   */
  quarantine(noteId: string, file: string, at: number): Promise<void>;
  /** Every file in the quarantine folder. */
  listQuarantined(): Promise<QuarantinedEntry[]>;
  /** Moves a quarantined `<note id>/<file>` back into place; `false` when the quarantine does not hold it. */
  restoreQuarantined(noteId: string, file: string): Promise<boolean>;
  /** Deletes one quarantined file for good; a missing file is fine. */
  removeQuarantined(noteId: string, file: string, at: number): Promise<void>;
}

/** Folder (inside the database's OPFS directory) where swept files wait before they are deleted. */
export const QUARANTINE_DIR = "postapad-trash";

export interface QuarantinedEntry {
  readonly noteId: string;
  /** The file's name in its note folder. */
  readonly file: string;
  readonly size: number;
  /** When it was quarantined (ms since epoch), from its name in the quarantine. */
  readonly quarantinedAt: number;
}

const QUARANTINED_NAME = /^(\d+)\.(.+)$/;
const quarantinedName = (file: string, at: number): string =>
  `${Math.max(0, Math.floor(at))}.${file}`;

export interface FileBlobEntry {
  readonly noteId: string;
  readonly file: string;
  readonly size: number;
  /** File mtime (ms since epoch); `0` when the browser did not say. */
  readonly modifiedAt: number;
}

interface DirectoryWithEntries {
  entries(): AsyncIterable<[string, FileSystemHandle]>;
}

interface WritableFile {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}
interface FileHandleLike {
  createWritable?: () => Promise<WritableFile>;
  move?: (dir: FileSystemDirectoryHandle, name: string) => Promise<void>;
}

async function writeFile(
  dir: FileSystemDirectoryHandle,
  file: string,
  bytes: Uint8Array,
): Promise<void> {
  const handle = (await dir.getFileHandle(file, { create: true })) as unknown as FileHandleLike;
  if (typeof handle.createWritable !== "function") throw new Error("no createWritable");
  const writable = await handle.createWritable();
  try {
    await writable.write(bytes);
    await writable.close();
  } catch (error) {
    await writable.abort?.().catch(() => undefined);
    throw error;
  }
}

/**
 * Moves `from/fromName` to `to/toName`: `move()` where the engine has it, else copy, then delete the source.
 * A failure never leaves the bytes only in a half-written copy: the source is deleted only after the copy closed.
 */
async function transfer(
  from: FileSystemDirectoryHandle,
  fromName: string,
  to: FileSystemDirectoryHandle,
  toName: string,
): Promise<void> {
  const handle = await from.getFileHandle(fromName);
  const movable = handle as unknown as FileHandleLike;
  if (typeof movable.move === "function") {
    try {
      await movable.move(to, toName);
      return;
    } catch {
      // Not supported here (or not across these folders): copy instead.
    }
  }
  const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
  try {
    await writeFile(to, toName, bytes);
  } catch (error) {
    await to.removeEntry(toName).catch(() => undefined);
    throw error;
  }
  await from.removeEntry(fromName);
}

async function* entriesOf(
  dir: FileSystemDirectoryHandle,
): AsyncIterable<[string, FileSystemHandle]> {
  yield* (dir as unknown as DirectoryWithEntries).entries();
}

function isNotFound(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

function mapError(error: unknown): unknown {
  if (error instanceof DOMException && error.name === "QuotaExceededError") {
    return new StorageError("quota-exceeded", "Storage is full.");
  }
  return error;
}

class OpfsBlobStore implements FileBlobStore {
  constructor(private readonly dir: FileSystemDirectoryHandle) {}

  private async noteDir(noteId: string, create: boolean): Promise<FileSystemDirectoryHandle> {
    return this.dir.getDirectoryHandle(noteId, { create });
  }

  async write(noteId: string, file: string, bytes: Uint8Array): Promise<void> {
    try {
      await writeFile(await this.noteDir(noteId, true), file, bytes);
    } catch (error) {
      await this.remove(noteId, file);
      throw mapError(error);
    }
  }

  async read(noteId: string, file: string): Promise<Uint8Array | null> {
    try {
      const dir = await this.noteDir(noteId, false);
      const handle = await dir.getFileHandle(file);
      return new Uint8Array(await (await handle.getFile()).arrayBuffer());
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async remove(noteId: string, file: string): Promise<void> {
    try {
      const dir = await this.noteDir(noteId, false);
      await dir.removeEntry(file);
    } catch {
      // Already gone, or OPFS unavailable: nothing to clean up.
    }
  }

  async removeNote(noteId: string): Promise<void> {
    try {
      await this.dir.removeEntry(noteId, { recursive: true });
    } catch {
      // Already gone.
    }
  }

  async list(): Promise<FileBlobEntry[]> {
    const out: FileBlobEntry[] = [];
    for await (const [noteId, entry] of entriesOf(this.dir)) {
      if (entry.kind !== "directory" || noteId === QUARANTINE_DIR) continue;
      const noteDir = entry as FileSystemDirectoryHandle;
      for await (const [file, handle] of entriesOf(noteDir)) {
        if (handle.kind !== "file") continue;
        try {
          const f = await (handle as FileSystemFileHandle).getFile();
          out.push({ noteId, file, size: f.size, modifiedAt: f.lastModified });
        } catch {
          // Removed while listing.
        }
      }
    }
    return out;
  }

  private quarantineDir(create: boolean): Promise<FileSystemDirectoryHandle> {
    return this.dir.getDirectoryHandle(QUARANTINE_DIR, { create });
  }

  async quarantine(noteId: string, file: string, at: number): Promise<void> {
    const noteDir = await this.noteDir(noteId, false);
    const held = await (
      await this.quarantineDir(true)
    ).getDirectoryHandle(noteId, { create: true });
    await transfer(noteDir, file, held, quarantinedName(file, at));
  }

  async listQuarantined(): Promise<QuarantinedEntry[]> {
    const out: QuarantinedEntry[] = [];
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await this.quarantineDir(false);
    } catch (error) {
      if (isNotFound(error)) return out;
      throw error;
    }
    for await (const [noteId, entry] of entriesOf(dir)) {
      if (entry.kind !== "directory") continue;
      for await (const [name, handle] of entriesOf(entry as FileSystemDirectoryHandle)) {
        const m = QUARANTINED_NAME.exec(name);
        if (handle.kind !== "file" || !m) continue;
        try {
          const f = await (handle as FileSystemFileHandle).getFile();
          out.push({ noteId, file: m[2]!, size: f.size, quarantinedAt: Number(m[1]) });
        } catch {
          // Removed while listing.
        }
      }
    }
    return out;
  }

  /** Name of `file` in the note's quarantine folder (the newest one when there are several), or `null`. */
  private async findQuarantined(
    noteId: string,
    file: string,
  ): Promise<{ dir: FileSystemDirectoryHandle; name: string } | null> {
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await (await this.quarantineDir(false)).getDirectoryHandle(noteId);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    let best: { name: string; at: number } | null = null;
    for await (const [name, handle] of entriesOf(dir)) {
      const m = QUARANTINED_NAME.exec(name);
      if (handle.kind !== "file" || m?.[2] !== file) continue;
      const at = Number(m[1]);
      if (!best || at > best.at) best = { name, at };
    }
    return best ? { dir, name: best.name } : null;
  }

  async restoreQuarantined(noteId: string, file: string): Promise<boolean> {
    const found = await this.findQuarantined(noteId, file);
    if (!found) return false;
    const noteDir = await this.noteDir(noteId, true);
    try {
      await noteDir.getFileHandle(file);
      return true; // already back in place (restored by another call)
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    await transfer(found.dir, found.name, noteDir, file);
    return true;
  }

  async removeQuarantined(noteId: string, file: string, at: number): Promise<void> {
    try {
      const held = await (await this.quarantineDir(false)).getDirectoryHandle(noteId);
      await held.removeEntry(quarantinedName(file, at));
    } catch {
      // Already gone.
    }
  }
}

/**
 * Opens (and proves usable) the OPFS directory `<root>/<name>`. Returns `null` when
 * OPFS is missing or cannot write, so callers fall back to IndexedDB rows.
 */
export async function openOpfsBlobStore(name: string): Promise<FileBlobStore | null> {
  try {
    const storage = typeof navigator === "undefined" ? undefined : navigator.storage;
    if (!storage || typeof storage.getDirectory !== "function") return null;
    const root = await storage.getDirectory();
    const dir = await root.getDirectoryHandle(name, { create: true });
    const store = new OpfsBlobStore(dir);
    // Probe a real write: some engines expose OPFS but only allow it in workers.
    await store.write("probe", "p", new Uint8Array([1]));
    await store.removeNote("probe");
    return store;
  } catch {
    return null;
  }
}

/**
 * Deletes the OPFS directory of a database (used when a database is deleted). Nothing stored, or no usable OPFS in this
 * browser, is fine; any other failure is thrown so the caller does not report the files as gone.
 */
export async function deleteOpfsBlobStore(name: string): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.storage !== "object" ||
    !("getDirectory" in navigator.storage)
  )
    return;
  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch {
    // The origin-private file system cannot be opened here (WebKit under automation, private modes): nothing
    // could have been stored in it, and openOpfsBlobStore treats the same failure as "no OPFS".
    return;
  }
  try {
    await root.removeEntry(name, { recursive: true });
  } catch (err) {
    if (err instanceof DOMException && err.name === "NotFoundError") return;
    throw err;
  }
}
