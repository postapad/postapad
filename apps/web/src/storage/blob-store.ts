// Attachment bytes in the browser's origin-private file system (OPFS), with the
// IndexedDB ArrayBuffer fallback living in `idb-backend.ts` (blob rows without a file).
// Layout: <root>/<database name>/<note id>/<file>. File names are chosen by the
// backend (unique per write), never taken from the user, so they are always safe.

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
  /** Every file under every note directory, with its size and last-modified time. */
  list(): Promise<FileBlobEntry[]>;
}

export interface FileBlobEntry {
  readonly noteId: string;
  readonly file: string;
  readonly size: number;
  /** File mtime (ms since epoch); `0` when the browser did not say. */
  readonly modifiedAt: number;
}

type DirectoryWithEntries = {
  entries(): AsyncIterable<[string, FileSystemHandle]>;
};

interface WritableFile {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}
type FileHandleLike = { createWritable?: () => Promise<WritableFile> };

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
      const dir = await this.noteDir(noteId, true);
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
    for await (const [noteId, entry] of (this.dir as unknown as DirectoryWithEntries).entries()) {
      if (entry.kind !== "directory") continue;
      const noteDir = entry as FileSystemDirectoryHandle;
      for await (const [file, handle] of (noteDir as unknown as DirectoryWithEntries).entries()) {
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

/** Deletes the OPFS directory of a database (used when a database is deleted). */
export async function deleteOpfsBlobStore(name: string): Promise<void> {
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(name, { recursive: true });
  } catch {
    // Nothing stored.
  }
}
