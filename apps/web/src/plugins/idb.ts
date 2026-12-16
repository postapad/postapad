// The plugin database: installed plugin records, their code, the user's grants and the plugins' own data, in one
// IndexedDB database per profile (`names().pluginsDb`). Device only: it is never exported, synced or put in the vault,
// so a synced vault cannot carry executable code to another device. The stores are reached through the small `Kv`
// interface, so the runtime is tested with the in-memory twin below.
import type { PluginGrant, PluginManifest } from "@postapad/plugin-api";

/** An installed plugin (code is in the `code` store under the same id). */
export interface StoredPlugin {
  id: string;
  version: string;
  manifest: PluginManifest;
  /** The user turned the plugin on (and, for consent, approved what it asks for). */
  enabled: boolean;
  /** Key id of the verified signature; null for an unsigned package. */
  signerKey: string | null;
  signedByPostapad: boolean;
  installedAt: number;
}

/** The bytes of every file of a bundle (`manifest.json` excluded), keyed by its path in the package. */
export interface StoredCode {
  files: Record<string, Uint8Array>;
}

export interface Kv<T> {
  get(key: string): Promise<T | undefined>;
  put(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  /** Keys that start with `prefix` (all keys when omitted), in order. */
  keys(prefix?: string): Promise<string[]>;
  /** Entries whose key starts with `prefix`, in key order. */
  entries(prefix?: string): Promise<[string, T][]>;
  /** Removes every entry whose key starts with `prefix`. */
  deletePrefix(prefix: string): Promise<void>;
}

export interface PluginDb {
  plugins: Kv<StoredPlugin>;
  code: Kv<StoredCode>;
  grants: Kv<PluginGrant>;
  /** Key: `<pluginId>\u0000<storage key>`. */
  data: Kv<unknown>;
}

/**
 * Records written by an older web version lack manifest fields that later versions always have (API 1.1 added
 * `netUser`). Every read of the `plugins` store goes through this, so the rest of the app sees a complete manifest.
 * The stored record is not rewritten here; it is only completed in memory.
 */
export function completeStoredPlugin(p: StoredPlugin): StoredPlugin {
  if (Array.isArray((p.manifest as Partial<PluginManifest>).netUser)) return p;
  return { ...p, manifest: { ...p.manifest, netUser: [] } };
}

function completingKv(kv: Kv<StoredPlugin>): Kv<StoredPlugin> {
  return {
    ...kv,
    get: async (k) => {
      const p = await kv.get(k);
      return p && completeStoredPlugin(p);
    },
    entries: async (prefix) =>
      (await kv.entries(prefix)).map(([k, p]): [string, StoredPlugin] => [
        k,
        completeStoredPlugin(p),
      ]),
  };
}

const STORES = ["plugins", "code", "grants", "data"] as const;

export const dataKey = (pluginId: string, key: string): string => `${pluginId}\u0000${key}`;
export const dataPrefix = (pluginId: string): string => `${pluginId}\u0000`;

/** Memory twin of the database (tests, and the fallback when IndexedDB is unavailable). */
export function memoryPluginDb(): PluginDb {
  const kv = <T>(): Kv<T> => {
    const map = new Map<string, T>();
    const sorted = (prefix = ""): [string, T][] =>
      [...map.entries()].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
    return {
      get: (k) => Promise.resolve(map.has(k) ? structuredClone(map.get(k)) : undefined),
      put: (k, v) => {
        map.set(k, structuredClone(v));
        return Promise.resolve();
      },
      delete: (k) => {
        map.delete(k);
        return Promise.resolve();
      },
      keys: (p) => Promise.resolve(sorted(p).map(([k]) => k)),
      entries: (p) => Promise.resolve(sorted(p).map(([k, v]) => [k, structuredClone(v)])),
      deletePrefix: (p) => {
        for (const [k] of sorted(p)) map.delete(k);
        return Promise.resolve();
      },
    };
  };
  return { plugins: completingKv(kv()), code: kv(), grants: kv(), data: kv() };
}

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
  });
}

/** The database `name` (a profile's `pluginsDb`). Opened on first use; reopened after another window deleted it. */
export function idbPluginDb(name: string, factory: IDBFactory = indexedDB): PluginDb {
  let opening: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = factory.open(name, 1);
      r.onupgradeneeded = () => {
        for (const s of STORES) {
          if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s);
        }
      };
      r.onsuccess = () => {
        const db = r.result;
        // A profile delete or an upgrade elsewhere must not be blocked by this connection.
        db.onversionchange = () => {
          db.close();
          opening = null;
        };
        db.onclose = () => {
          opening = null;
        };
        resolve(db);
      };
      r.onerror = () => {
        opening = null;
        reject(r.error ?? new Error("Could not open the plugin database"));
      };
    });
    return opening;
  };
  const run = async <R>(
    store: string,
    mode: IDBTransactionMode,
    fn: (s: IDBObjectStore) => IDBRequest<R>,
  ): Promise<R> => {
    const db = await open();
    const tx = db.transaction(store, mode);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
    const [result] = await Promise.all([request(fn(tx.objectStore(store))), done]);
    return result;
  };
  const range = (prefix: string | undefined): IDBKeyRange | undefined =>
    prefix ? IDBKeyRange.bound(prefix, `${prefix}￿`) : undefined;
  const kv = <T>(store: string): Kv<T> => ({
    get: (k) => run<T | undefined>(store, "readonly", (s) => s.get(k) as IDBRequest<T | undefined>),
    put: async (k, v) => {
      await run(store, "readwrite", (s) => s.put(v, k));
    },
    delete: async (k) => {
      await run(store, "readwrite", (s) => s.delete(k));
    },
    keys: async (p) => {
      const r = range(p);
      return (await run(store, "readonly", (s) => s.getAllKeys(r))) as string[];
    },
    entries: async (p) => {
      const r = range(p);
      const [keys, values] = await Promise.all([
        run(store, "readonly", (s) => s.getAllKeys(r)),
        run(store, "readonly", (s) => s.getAll(r)),
      ]);
      return (keys as string[]).map((k, i) => [k, values[i] as T]);
    },
    deletePrefix: async (p) => {
      await run(store, "readwrite", (s) => s.delete(range(p) ?? IDBKeyRange.lowerBound("")));
    },
  });
  return {
    plugins: completingKv(kv("plugins")),
    code: kv("code"),
    grants: kv("grants"),
    data: kv("data"),
  };
}
