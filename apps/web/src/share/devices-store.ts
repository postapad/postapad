// Paired devices (docs/CRYPTO.md §8): one record per device this device has paired with, plus this device's own
// name. IndexedDB `postapad-devices`, device-wide (every profile sees the same devices), device-local: never exported,
// synced or sent anywhere. Records hold public keys only; this device's private keys live sealed in
// `postapad-secrets` (identity.ts). Removing a record happens only on the user's "Remove device".
import { DEVICE_PAIRS_DB, storageChannelName } from "@postapad/core";
import { DEVICE_ID_PATTERN } from "./identity";

const DB_VERSION = 1;
const PAIRS = "pairs";
const META = "meta";
const OWN_NAME = "own-name";
const KEY_BYTES = 32;
/** Longest device name kept (characters); longer names from a peer are cut. */
export const DEVICE_NAME_MAX = 64;

export type PairVia = "code" | "qr-invite" | "qr-mutual";
const VIAS: readonly PairVia[] = ["code", "qr-invite", "qr-mutual"];

export interface PairRecord {
  deviceId: string;
  name: string;
  /** The device's Noise static public key (sessions authenticate against it). */
  noisePublic: Uint8Array;
  /** The device's public key for encrypted files. */
  agePublic: Uint8Array;
  /** When the pairing finished (ms since the epoch). */
  pairedAt: number;
  via: PairVia;
  /** Last time a session with the device completed (ms), or null when never. */
  lastSeen: number | null;
}

/**
 * A pairing (or a scanned key card) claims a device id or a key that another paired device already has. The existing
 * record is kept; `incoming` is what was refused, so the user can be asked.
 */
export class DeviceConflictError extends Error {
  constructor(
    readonly existing: PairRecord,
    readonly incoming: PairRecord,
  ) {
    super("A different paired device already uses this id or key.");
    this.name = "DeviceConflictError";
  }
}

export interface DevicesStore {
  /** Every paired device, oldest pairing first. Malformed records are left out (and left in place). */
  list(): Promise<PairRecord[]>;
  get(deviceId: string): Promise<PairRecord | null>;
  /** The paired device whose Noise public key this is (a session's authenticated peer), or null. */
  findByNoiseKey(noisePublic: Uint8Array): Promise<PairRecord | null>;
  /**
   * Stores a finished pairing. A device is identified by its Noise public key: pairing the same device again (same id
   * and key) refreshes its record; a record that claims the id or the key of a different paired device is refused with
   * a `DeviceConflictError` and nothing changes. Throws on a malformed record.
   */
  save(record: PairRecord): Promise<void>;
  /** The user's explicit "replace": forgets the records that clash with `record` (same id or same key), then stores it. */
  replace(record: PairRecord): Promise<void>;
  /** Forgets a paired device (the user's "Remove device" only). */
  remove(deviceId: string): Promise<void>;
  /** Moves `lastSeen` forward to `at` (never back); nothing happens for an unknown device. */
  markSeen(deviceId: string, at: number): Promise<void>;
  /** This device's own name, or null when the user never set one (callers show a default). */
  ownName(): Promise<string | null>;
  /** Sets this device's own name; an empty name clears it. Returns the name as stored. */
  setOwnName(name: string): Promise<string | null>;
  /** Calls `listener` after any change, made in this page or another one. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

/** Key-value storage the store needs (object stores `pairs` and `meta`). */
export interface DevicesBackend {
  get(store: string, key: string): Promise<unknown>;
  getAll(store: string): Promise<unknown[]>;
  put(store: string, key: string, value: unknown): Promise<void>;
  delete(store: string, key: string): Promise<void>;
  /** Reads `key` and writes `next(old)` in one transaction; `undefined` from `next` writes nothing. */
  update(store: string, key: string, next: (old: unknown) => unknown): Promise<void>;
}

/**
 * A device name as kept: control and format characters (line breaks, bidi controls; not the emoji joiner) become
 * spaces, whitespace collapses, the ends are trimmed, and at most DEVICE_NAME_MAX characters stay. Null when
 * nothing is left.
 */
export function normalizeDeviceName(name: string): string | null {
  const clean = name
    .replace(/(?!\u200d)[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cut = Array.from(clean).slice(0, DEVICE_NAME_MAX).join("").trim();
  return cut === "" ? null : cut;
}

const isKey = (v: unknown): v is Uint8Array => v instanceof Uint8Array && v.length === KEY_BYTES;
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** A copy of `v` when it is a well-formed record, else null (stored data and peers' data are checked alike). */
function checkRecord(v: unknown): PairRecord | null {
  if (typeof v !== "object" || v === null) return null;
  const r = v as Partial<Record<keyof PairRecord, unknown>>;
  if (typeof r.deviceId !== "string" || !DEVICE_ID_PATTERN.test(r.deviceId)) return null;
  if (typeof r.name !== "string") return null;
  const name = normalizeDeviceName(r.name);
  if (name === null) return null;
  if (!isKey(r.noisePublic) || !isKey(r.agePublic)) return null;
  if (!isTime(r.pairedAt)) return null;
  if (typeof r.via !== "string" || !VIAS.includes(r.via as PairVia)) return null;
  if (r.lastSeen !== null && !isTime(r.lastSeen)) return null;
  return {
    deviceId: r.deviceId,
    name,
    noisePublic: new Uint8Array(r.noisePublic),
    agePublic: new Uint8Array(r.agePublic),
    pairedAt: r.pairedAt,
    via: r.via as PairVia,
    lastSeen: r.lastSeen ?? null,
  };
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The store over `backend`. `channelName` names the BroadcastChannel that tells other pages about changes (null: this
 * page only, e.g. in tests).
 */
export function createDevicesStore(
  backend: DevicesBackend,
  channelName: string | null = storageChannelName(DEVICE_PAIRS_DB),
): DevicesStore {
  const listeners = new Set<() => void>();
  let channel: BroadcastChannel | null = null;
  const openChannel = (): BroadcastChannel | null => {
    if (channel || channelName === null || typeof BroadcastChannel === "undefined") return channel;
    channel = new BroadcastChannel(channelName);
    channel.onmessage = () => {
      for (const l of listeners) l();
    };
    return channel;
  };
  const changed = (): void => {
    openChannel()?.postMessage("changed");
    for (const l of listeners) l();
  };

  const all = async (): Promise<PairRecord[]> => {
    const out: PairRecord[] = [];
    for (const v of await backend.getAll(PAIRS)) {
      const r = checkRecord(v);
      if (r) out.push(r);
    }
    return out.sort((a, b) => a.pairedAt - b.pairedAt || (a.deviceId < b.deviceId ? -1 : 1));
  };

  return {
    list: all,
    async get(deviceId) {
      return checkRecord(await backend.get(PAIRS, deviceId));
    },
    async findByNoiseKey(noisePublic) {
      return (await all()).find((r) => sameBytes(r.noisePublic, noisePublic)) ?? null;
    },
    async save(record) {
      const r = checkRecord(record);
      if (!r) throw new Error("Not a valid paired device record.");
      const all0 = await all();
      const clash = all0.find(
        (o) => (o.deviceId === r.deviceId) !== sameBytes(o.noisePublic, r.noisePublic),
      );
      if (clash) throw new DeviceConflictError(clash, r);
      // The same device again: name and keys are refreshed; when it was paired and last seen are kept.
      const old = all0.find((o) => o.deviceId === r.deviceId);
      await backend.put(
        PAIRS,
        r.deviceId,
        old ? { ...r, pairedAt: old.pairedAt, lastSeen: old.lastSeen } : r,
      );
      changed();
    },
    async replace(record) {
      const r = checkRecord(record);
      if (!r) throw new Error("Not a valid paired device record.");
      for (const o of await all())
        if (o.deviceId === r.deviceId || sameBytes(o.noisePublic, r.noisePublic))
          await backend.delete(PAIRS, o.deviceId);
      await backend.put(PAIRS, r.deviceId, r);
      changed();
    },
    async remove(deviceId) {
      await backend.delete(PAIRS, deviceId);
      changed();
    },
    async markSeen(deviceId, at) {
      if (!isTime(at)) return;
      const state = { moved: false };
      await backend.update(PAIRS, deviceId, (old) => {
        const r = checkRecord(old);
        if (!r || (r.lastSeen !== null && r.lastSeen >= at)) return undefined;
        state.moved = true;
        return { ...r, lastSeen: at };
      });
      if (state.moved) changed();
    },
    async ownName() {
      const v = await backend.get(META, OWN_NAME);
      return typeof v === "string" ? normalizeDeviceName(v) : null;
    },
    async setOwnName(name) {
      const n = normalizeDeviceName(name);
      if (n === null) await backend.delete(META, OWN_NAME);
      else await backend.put(META, OWN_NAME, n);
      changed();
      return n;
    },
    subscribe(listener) {
      listeners.add(listener);
      openChannel();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && channel) {
          channel.close();
          channel = null;
        }
      };
    },
  };
}

/** The real backend: IndexedDB `postapad-devices`. Opens lazily, on first use. */
export function createIdbDevicesBackend(factory?: IDBFactory): DevicesBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const open = (): Promise<IDBDatabase> => {
    dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
      const idb = factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
      if (!idb) {
        reject(new Error("IndexedDB is unavailable"));
        return;
      }
      const req = idb.open(DEVICE_PAIRS_DB, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PAIRS)) db.createObjectStore(PAIRS);
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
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

  /** Runs `fn` in one transaction on `store`; resolves with what `fn` set once the transaction has committed. */
  const run = async <T>(
    store: string,
    mode: IDBTransactionMode,
    fn: (s: IDBObjectStore, done: (v: T) => void) => void,
  ): Promise<T> => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction(store, mode);
      } catch (e) {
        dbPromise = null; // a closed connection: reopen next time
        reject(e instanceof Error ? e : new Error("IndexedDB transaction failed"));
        return;
      }
      let result: T;
      try {
        fn(tx.objectStore(store), (v) => {
          result = v;
        });
      } catch (e) {
        tx.abort();
        reject(e instanceof Error ? e : new Error("IndexedDB request failed"));
        return;
      }
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  };

  return {
    get: (store, key) =>
      run<unknown>(store, "readonly", (s, done) => {
        const r = s.get(key);
        r.onsuccess = () => done(r.result);
      }),
    getAll: (store) =>
      run<unknown[]>(store, "readonly", (s, done) => {
        const r = s.getAll();
        r.onsuccess = () => done(r.result);
      }),
    put: (store, key, value) =>
      run<undefined>(store, "readwrite", (s) => {
        s.put(value, key);
      }),
    delete: (store, key) =>
      run<undefined>(store, "readwrite", (s) => {
        s.delete(key);
      }),
    update: (store, key, next) =>
      run<undefined>(store, "readwrite", (s) => {
        const r = s.get(key);
        r.onsuccess = () => {
          const v = next(r.result);
          if (v !== undefined) s.put(v, key);
        };
      }),
  };
}

let shared: DevicesStore | null = null;

/** The app's paired-devices store over IndexedDB. */
export function pairedDevices(): DevicesStore {
  shared ??= createDevicesStore(createIdbDevicesBackend());
  return shared;
}
