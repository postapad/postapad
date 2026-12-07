// The Dreaming proposals of one profile (IndexedDB `postapad-ai-dream` / `postapad-p-<id>-ai-dream`, name from
// `profileStoreNames`): stores `proposals` (keyPath fingerprint), `suppressed` ("Not again": keyPath fingerprint) and
// `meta` (keyPath k). Device only: never exported, synced or sent anywhere. Proposals stay until the user decides.
import type { DreamProposal } from "@postapad/core";

export const DREAM_DB_VERSION = 1;

/** What it takes to undo an accepted proposal: the revision saved before each touched note was changed. */
export interface DreamUndoStep {
  noteId: string;
  revisionId: string;
  /** The note's rev right after the change; undo is offered only while the note is still at it. */
  rev: string;
}

export interface DreamRecord {
  fingerprint: string;
  state: "open" | "accepted";
  proposal: DreamProposal;
  /** Titles of the notes the card names, as they were when the proposal was made. */
  titles: Record<string, string>;
  run: { at: number; providerId: string; model: string };
  accepted?: {
    at: number;
    undo: DreamUndoStep[];
    /** Notes moved to the trash by the accept (merge) and the group a moved note came from. */
    trashed: string[];
    moved: { noteId: string; from: string } | null;
  };
}

export interface DreamStore {
  list(): Promise<DreamRecord[]>;
  put(records: readonly DreamRecord[]): Promise<void>;
  remove(fingerprint: string): Promise<void>;
  suppressed(): Promise<Set<string>>;
  suppress(fingerprint: string): Promise<void>;
  /** The time of the last finished run (ms), or null. */
  lastRun(): Promise<number | null>;
  setLastRun(at: number): Promise<void>;
}

const req = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
  });

export function openDreamDb(name: string, factory: IDBFactory = indexedDB): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = factory.open(name, DREAM_DB_VERSION);
    open.onupgradeneeded = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains("proposals"))
        db.createObjectStore("proposals", { keyPath: "fingerprint" });
      if (!db.objectStoreNames.contains("suppressed"))
        db.createObjectStore("suppressed", { keyPath: "fingerprint" });
      if (!db.objectStoreNames.contains("meta")) {
        const meta = db.createObjectStore("meta", { keyPath: "k" });
        meta.put({ k: "schema", v: DREAM_DB_VERSION });
      }
    };
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    open.onerror = () => reject(open.error ?? new Error("IndexedDB open failed"));
    open.onblocked = () => reject(new Error("The Dreaming database is blocked."));
  });
}

/** Deletes the database (profile delete). */
export function deleteDreamDb(name: string, factory: IDBFactory = indexedDB): Promise<void> {
  return new Promise((resolve) => {
    const r = factory.deleteDatabase(name);
    r.onsuccess = () => resolve();
    r.onerror = () => resolve();
    r.onblocked = () => resolve();
  });
}

const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });

/** A record that does not read as a proposal record is skipped when listing (and never deleted). */
function isRecord(v: unknown): v is DreamRecord {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Partial<Record<keyof DreamRecord, unknown>>;
  return (
    typeof r.fingerprint === "string" &&
    (r.state === "open" || r.state === "accepted") &&
    typeof r.proposal === "object" &&
    typeof r.run === "object"
  );
}

export function createIdbDreamStore(db: IDBDatabase): DreamStore {
  return {
    async list() {
      const rows = await req(
        db.transaction("proposals", "readonly").objectStore("proposals").getAll(),
      );
      return (rows as unknown[]).filter(isRecord).sort((a, b) => b.run.at - a.run.at);
    },
    async put(records) {
      const tx = db.transaction("proposals", "readwrite");
      for (const r of records) tx.objectStore("proposals").put(r);
      await done(tx);
    },
    async remove(fingerprint) {
      const tx = db.transaction("proposals", "readwrite");
      tx.objectStore("proposals").delete(fingerprint);
      await done(tx);
    },
    async suppressed() {
      const keys = await req(
        db.transaction("suppressed", "readonly").objectStore("suppressed").getAllKeys(),
      );
      return new Set((keys as unknown[]).filter((k): k is string => typeof k === "string"));
    },
    async suppress(fingerprint) {
      const tx = db.transaction("suppressed", "readwrite");
      tx.objectStore("suppressed").put({ fingerprint });
      await done(tx);
    },
    async lastRun() {
      const row = (await req(
        db.transaction("meta", "readonly").objectStore("meta").get("lastRun"),
      )) as { v?: unknown } | undefined;
      return typeof row?.v === "number" ? row.v : null;
    },
    async setLastRun(at) {
      const tx = db.transaction("meta", "readwrite");
      tx.objectStore("meta").put({ k: "lastRun", v: at });
      await done(tx);
    },
  };
}

/** In-memory store (tests). */
export function createMemoryDreamStore(): DreamStore {
  const rows = new Map<string, DreamRecord>();
  const sup = new Set<string>();
  let last: number | null = null;
  return {
    list: () => Promise.resolve([...rows.values()].sort((a, b) => b.run.at - a.run.at)),
    put: (rs) => {
      for (const r of rs) rows.set(r.fingerprint, structuredClone(r));
      return Promise.resolve();
    },
    remove: (f) => {
      rows.delete(f);
      return Promise.resolve();
    },
    suppressed: () => Promise.resolve(new Set(sup)),
    suppress: (f) => {
      sup.add(f);
      return Promise.resolve();
    },
    lastRun: () => Promise.resolve(last),
    setLastRun: (at) => {
      last = at;
      return Promise.resolve();
    },
  };
}
