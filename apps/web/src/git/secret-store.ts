// The profile's git database (`ProfileStoreNames.gitSecretsDb`, `postapad-` prefixed). Store `secrets` has one record,
// the wrapped token and its non-extractable key; store `sync` holds the device-local sync state of the vault (repo,
// connection time, base index, blob id cache; docs/GIT-SYNC.md section 4). Kept apart from the notes database so no
// notes export, backup or debug report ever reads either. A profile purge deletes the whole database.
import type { SecretRecordStore, WrappedTokenRecord } from "./token-vault";

const STORE = "secrets";
const SYNC_STORE = "sync";
const KEY = "github-token";

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
  });
}

function openDb(name: string): Promise<IDBDatabase> {
  if (!name.startsWith("postapad-"))
    return Promise.reject(new Error("Database names start with postapad-"));
  const open = indexedDB.open(name, 2);
  open.onupgradeneeded = () => {
    for (const store of [STORE, SYNC_STORE])
      if (!open.result.objectStoreNames.contains(store)) open.result.createObjectStore(store);
  };
  return request(open);
}

async function run<T>(
  name: string,
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
  store: string = STORE,
): Promise<T> {
  const db = await openDb(name);
  try {
    const tx = db.transaction(store, mode);
    // The completion promise exists before the request is awaited: a browser that delivers the continuation after
    // the transaction has finished (see the storage retry) would otherwise never settle.
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
    const [result] = await Promise.all([request(fn(tx.objectStore(store))), done]);
    return result;
  } finally {
    db.close();
  }
}

/** The record store of one profile's git secrets database. */
export function openSecretStore(dbName: string): SecretRecordStore {
  return {
    async get() {
      const v = (await run(dbName, "readonly", (s) => s.get(KEY))) as unknown;
      return (v ?? null) as WrappedTokenRecord | null;
    },
    async put(record) {
      await run(dbName, "readwrite", (s) => s.put(record, KEY));
    },
    async delete() {
      await run(dbName, "readwrite", (s) => s.delete(KEY));
    },
  };
}

/** Keyed records of the sync state (structured-cloneable values only). */
export interface SyncRecordStore {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  /** One transaction for many records. */
  getMany(keys: readonly string[]): Promise<unknown[]>;
  putMany(entries: readonly (readonly [string, unknown])[]): Promise<void>;
  /** Removes every record whose key starts with `prefix`. */
  deletePrefix(prefix: string): Promise<void>;
}

/** The sync-state record store of one profile's git database. */
export function openSyncRecordStore(dbName: string): SyncRecordStore {
  return {
    async get(key) {
      return ((await run(dbName, "readonly", (s) => s.get(key), SYNC_STORE)) as unknown) ?? null;
    },
    async put(key, value) {
      await run(dbName, "readwrite", (s) => s.put(value, key), SYNC_STORE);
    },
    async getMany(keys) {
      const db = await openDb(dbName);
      try {
        const tx = db.transaction(SYNC_STORE, "readonly");
        const store = tx.objectStore(SYNC_STORE);
        return await Promise.all(
          keys.map(async (k) => ((await request(store.get(k))) as unknown) ?? null),
        );
      } finally {
        db.close();
      }
    },
    async putMany(entries) {
      const db = await openDb(dbName);
      try {
        const tx = db.transaction(SYNC_STORE, "readwrite");
        const store = tx.objectStore(SYNC_STORE);
        for (const [k, v] of entries) store.put(v, k);
        await new Promise<void>((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
          tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
        });
      } finally {
        db.close();
      }
    },
    async deletePrefix(prefix) {
      await run(
        dbName,
        "readwrite",
        (s) => s.delete(IDBKeyRange.bound(prefix, `${prefix}￿`)),
        SYNC_STORE,
      );
    },
  };
}

/** Deletes a profile's git secrets database (profile purge). Resolves when done or when there is none. */
export function deleteGitSecrets(dbName: string): Promise<void> {
  if (typeof indexedDB === "undefined" || !dbName.startsWith("postapad-")) return Promise.resolve();
  return new Promise((resolve) => {
    const r = indexedDB.deleteDatabase(dbName);
    // Blocked or failed: the record is still wrapped by a non-extractable key; the profile's data is gone either way.
    r.onsuccess = r.onerror = r.onblocked = () => resolve();
  });
}
