// Persistence of CRDT state (docs/SYNC.md 9): a device-local cache, never inside the vault, safe to delete. The hub
// and guests talk to `YDocStore`; the browser implementation keeps one record per `[hub, noteId]` in the IndexedDB
// database `postapad-ydocs`. Only the shapes of IndexedDB that are used are declared here, so this package needs no
// DOM typings and the store can be tested with a fake factory.

import type { GuestRecord } from "./lineage";

/**
 * One persisted document: lineage, hub id, encoded state and the fallback base text. A hub's record keeps in `base`
 * the text it knew to be on disk, in `dirty` whether its state holds a change the file lacks, and in `writing` the
 * text of a file write that had started (it may have landed after this record) (docs/SYNC.md 9).
 */
export type StoredDoc = GuestRecord & { readonly dirty?: boolean; readonly writing?: string };

export interface YDocStore {
  get(hub: string, noteId: string): Promise<StoredDoc | null>;
  put(record: StoredDoc): Promise<void>;
  delete(hub: string, noteId: string): Promise<void>;
}

/** In-memory store for tests and sessions that must not touch disk. */
export class MemoryYDocStore implements YDocStore {
  private readonly records = new Map<string, StoredDoc>();
  private static key(hub: string, noteId: string): string {
    return JSON.stringify([hub, noteId]);
  }
  get(hub: string, noteId: string): Promise<StoredDoc | null> {
    return Promise.resolve(this.records.get(MemoryYDocStore.key(hub, noteId)) ?? null);
  }
  put(record: StoredDoc): Promise<void> {
    this.records.set(MemoryYDocStore.key(record.hub, record.noteId), record);
    return Promise.resolve();
  }
  delete(hub: string, noteId: string): Promise<void> {
    this.records.delete(MemoryYDocStore.key(hub, noteId));
    return Promise.resolve();
  }
}

export const YDOCS_DB_NAME = "postapad-ydocs";
export const YDOCS_DB_VERSION = 1;
export const YDOCS_STORE_NAME = "docs";

// The parts of IndexedDB the store uses (structurally compatible with the DOM types).
interface IdbRequest<T> {
  result: T;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}
interface IdbOpenRequest extends IdbRequest<IdbDatabase> {
  onupgradeneeded: (() => void) | null;
  onblocked: (() => void) | null;
}
interface IdbObjectStore {
  get(key: readonly string[]): IdbRequest<unknown>;
  put(value: unknown): IdbRequest<unknown>;
  delete(key: readonly string[]): IdbRequest<unknown>;
}
interface IdbTransaction {
  objectStore(name: string): IdbObjectStore;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  error: unknown;
}
interface IdbDatabase {
  objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string, options: { keyPath: string[] }): unknown;
  transaction(name: string, mode: "readonly" | "readwrite"): IdbTransaction;
  close(): void;
  onversionchange: (() => void) | null;
}
export interface IdbFactoryLike {
  open(name: string, version: number): IdbOpenRequest;
}

function isStoredDoc(v: unknown): v is StoredDoc {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.hub === "string" &&
    typeof r.noteId === "string" &&
    typeof r.lineage === "string" &&
    typeof r.epoch === "number" &&
    typeof r.base === "string" &&
    r.update instanceof Uint8Array
  );
}

/** IndexedDB-backed store (`postapad-ydocs`). Opens lazily; closes itself when another tab upgrades the database. */
export class IndexedDbYDocStore implements YDocStore {
  private db: Promise<IdbDatabase> | null = null;

  constructor(private readonly factory: IdbFactoryLike) {}

  private open(): Promise<IdbDatabase> {
    this.db ??= new Promise<IdbDatabase>((resolve, reject) => {
      const req = this.factory.open(YDOCS_DB_NAME, YDOCS_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(YDOCS_STORE_NAME)) {
          db.createObjectStore(YDOCS_STORE_NAME, { keyPath: ["hub", "noteId"] });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          this.db = null;
        };
        resolve(db);
      };
      req.onerror = () => reject(toError(req.error));
      req.onblocked = () => reject(new Error("postapad-ydocs is blocked by another tab"));
    });
    this.db.catch(() => {
      this.db = null;
    });
    return this.db;
  }

  private async run<T>(
    mode: "readonly" | "readwrite",
    op: (store: IdbObjectStore) => IdbRequest<T>,
  ): Promise<T> {
    const db = await this.open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(YDOCS_STORE_NAME, mode);
      const req = op(tx.objectStore(YDOCS_STORE_NAME));
      // A write is durable only when its transaction completes.
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(toError(tx.error ?? req.error));
      tx.onabort = () => reject(toError(tx.error));
    });
  }

  async get(hub: string, noteId: string): Promise<StoredDoc | null> {
    const v = await this.run("readonly", (s) => s.get([hub, noteId]));
    return isStoredDoc(v) ? v : null;
  }

  async put(record: StoredDoc): Promise<void> {
    await this.run("readwrite", (s) => s.put(record));
  }

  async delete(hub: string, noteId: string): Promise<void> {
    await this.run("readwrite", (s) => s.delete([hub, noteId]));
  }
}

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error("IndexedDB request failed");
}
