// Remembered secrets on this device: AES-GCM with a non-extractable CryptoKey, both kept in IndexedDB
// `postapad-secrets` (origin-shared store names carry the postapad prefix). Protects copies of profile files and exports, not script running in the origin.
import { DEVICE_SECRETS_DB } from "@postapad/core";
// The backend and crypto are injected so tests need no browser. The git token store has its own per-profile database.

export const SECRETS_DB_NAME = DEVICE_SECRETS_DB;
const STORE = "kv";
const WRAP_KEY = "wrap-key";
const SECRET_PREFIX = "secret:";

/** Minimal key-value storage the secret store needs. */
export interface SecretBackend {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  /** Stores `value` only when `key` is absent, atomically. False when a value already exists. */
  add(key: string, value: unknown): Promise<boolean>;
  delete(key: string): Promise<void>;
}

/** Secrets by name; names are caller-chosen and namespaced by the caller (e.g. `ai:<providerId>`). */
export interface SecretStore {
  has(name: string): Promise<boolean>;
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  remove(name: string): Promise<void>;
}

/** One read of a sealed record: nothing stored, stored but not openable (lost wrapping key, damage), or the value. */
export type SecretRead =
  { kind: "absent" } | { kind: "unreadable" } | { kind: "ok"; value: string };

/** The sealed store also offers an atomic "store only if absent" and a read that tells absent from unreadable. */
export interface WrappedSecretStore extends SecretStore {
  /** Seals and stores `value` only when `name` holds nothing. False when a record already exists (kept as it is). */
  add(name: string, value: string): Promise<boolean>;
  /** Reads `name` once; `get` is this with "unreadable" folded into null. */
  read(name: string): Promise<SecretRead>;
}

interface Sealed {
  iv: Uint8Array;
  data: ArrayBuffer;
}

const isSealed = (v: unknown): v is Sealed =>
  typeof v === "object" &&
  v !== null &&
  (v as Sealed).iv instanceof Uint8Array &&
  (v as Sealed).data instanceof ArrayBuffer;

/** Secrets sealed with a per-device wrapping key. A record that cannot be opened reads as absent. */
export function createWrappedSecretStore(
  backend: SecretBackend,
  crypto: Crypto = globalThis.crypto,
): WrappedSecretStore {
  let cached: CryptoKey | null = null;

  // Get-or-create is atomic in the backend (`add`): two tabs racing end up with the one stored key.
  const loadKey = async (): Promise<CryptoKey> => {
    const existing = await backend.get(WRAP_KEY);
    if (existing) return existing as CryptoKey;
    const fresh = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    if (await backend.add(WRAP_KEY, fresh)) return fresh;
    const winner = await backend.get(WRAP_KEY);
    if (!winner) throw new Error("The wrapping key could not be stored.");
    return winner as CryptoKey;
  };
  const wrapKey = async (): Promise<CryptoKey> => (cached ??= await loadKey());
  /** The stored key when it differs from the cached one (another tab replaced it), else null. */
  const refreshKey = async (): Promise<CryptoKey | null> => {
    const stored = await backend.get(WRAP_KEY);
    if (!stored || stored === cached) return null;
    cached = stored as CryptoKey;
    return cached;
  };
  const seal = async (value: string): Promise<Sealed> => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      await wrapKey(),
      new TextEncoder().encode(value),
    );
    return { iv, data };
  };
  const open = (rec: Sealed, key: CryptoKey): Promise<ArrayBuffer> =>
    crypto.subtle.decrypt({ name: "AES-GCM", iv: rec.iv as BufferSource }, key, rec.data);

  const read = async (name: string): Promise<SecretRead> => {
    const rec = await backend.get(SECRET_PREFIX + name);
    if (rec === undefined || rec === null) return { kind: "absent" };
    if (!isSealed(rec)) return { kind: "unreadable" };
    try {
      let plain: ArrayBuffer;
      try {
        plain = await open(rec, await wrapKey());
      } catch {
        const next = await refreshKey(); // a stale cached key: retry once with the stored one
        if (!next) return { kind: "unreadable" };
        plain = await open(rec, next);
      }
      return { kind: "ok", value: new TextDecoder().decode(plain) };
    } catch {
      return { kind: "unreadable" };
    }
  };

  return {
    async has(name) {
      return isSealed(await backend.get(SECRET_PREFIX + name));
    },
    async get(name) {
      const r = await read(name);
      return r.kind === "ok" ? r.value : null;
    },
    read,
    async set(name, value) {
      await backend.put(SECRET_PREFIX + name, await seal(value));
    },
    async add(name, value) {
      return backend.add(SECRET_PREFIX + name, await seal(value));
    },
    async remove(name) {
      await backend.delete(SECRET_PREFIX + name);
    },
  };
}

/** The real backend over IndexedDB (`postapad-secrets`, object store `kv`). Opens lazily, on first use. */
export function createIdbSecretBackend(factory?: IDBFactory): SecretBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const idb = factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      if (!idb) {
        reject(new Error("IndexedDB is unavailable"));
        return;
      }
      const req = idb.open(SECRETS_DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => {
        const db = req.result;
        // Another tab upgrades or deletes the database: let go so it is not blocked, reopen on next use.
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    }).catch((e: unknown) => {
      dbPromise = null;
      throw e;
    });
    return dbPromise;
  };

  /** Runs one request in its own transaction and resolves when the transaction has committed. */
  const run = async <T>(
    mode: IDBTransactionMode,
    fn: (s: IDBObjectStore) => IDBRequest<T>,
    onRequestError?: (r: IDBRequest<T>, e: Event) => void,
  ): Promise<T> => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction(STORE, mode);
      } catch (e) {
        dbPromise = null; // a closed connection: reopen next time
        reject(e instanceof Error ? e : new Error("IndexedDB transaction failed"));
        return;
      }
      const r = fn(tx.objectStore(STORE));
      let result: T;
      r.onsuccess = () => {
        result = r.result;
      };
      r.onerror = (e) => onRequestError?.(r, e);
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? r.error ?? new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  };

  return {
    get: (key) => run<unknown>("readonly", (s) => s.get(key)),
    put: async (key, value) => {
      await run("readwrite", (s) => s.put(value, key));
    },
    add: async (key, value) => {
      const state = { added: true };
      try {
        await run(
          "readwrite",
          (s) => s.add(value, key),
          (r, e) => {
            if (r.error?.name === "ConstraintError") {
              e.preventDefault(); // the key exists: not a failure, the transaction still commits
              state.added = false;
            }
          },
        );
      } catch (e) {
        if (state.added) throw e;
      }
      return state.added;
    },
    delete: async (key) => {
      await run("readwrite", (s) => s.delete(key));
    },
  };
}
