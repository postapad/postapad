// Bundled for the browser by storage-idb.spec.ts: registers the storage conformance
// suite against IdbBackend and exposes each case on `window.__conformance`.
import {
  defineStorageConformance,
  type ConformanceHarness,
} from "@postapad/core/storage/conformance";
import type { NoteRecord, NoteSummary, StorageBackend } from "@postapad/core";
import { IdbBackend, type BlobPlacement } from "../../src/storage/idb-backend";

/** What `inspect` reports about a database opened (and upgraded when older) by IdbBackend. */
export interface Inspection {
  notes: NoteSummary[];
  trash: NoteSummary[];
  records: Array<NoteRecord | null>;
  groups: string[];
  labels: string | null;
  blob: number[] | null;
  /** Rev of a write made after opening (shows the rev counter carried over). */
  writeRev: string;
}

interface Api {
  run(mode: BlobPlacement, key: string): Promise<void>;
  usesOpfs(): Promise<boolean>;
  /** Opens database `name` with IdbBackend, reads everything, writes `noteId` once, closes. */
  inspect(name: string, noteId: string, blobName: string): Promise<Inspection>;
  /**
   * Runs `createMany(texts, {chunkSize})` on a fresh database while every IndexedDB `put` of a text containing a
   * key of `faults` throws: "quota" as a full disk (`QuotaExceededError`), "other" as any other failure. Returns the
   * per-item outcome (`ok` or the error code) and the texts stored afterwards, in the order given.
   */
  createManyWithFaults(
    texts: string[],
    chunkSize: number,
    faults: Record<string, "quota" | "other">,
  ): Promise<{ codes: string[]; stored: string[] }>;
}
declare global {
  interface Window {
    __conformance: Api;
  }
}

const dbNames = new WeakMap<StorageBackend, string>();
let counter = 0;

function harness(blobs: BlobPlacement): ConformanceHarness {
  const open = async (name: string): Promise<StorageBackend> => {
    const backend = await IdbBackend.open({ name, blobs });
    dbNames.set(backend, name);
    return backend;
  };
  return {
    create: () => open(`postapad-conf-${Date.now().toString(36)}-${counter++}`),
    peer: (backend) => open(dbNames.get(backend)!),
    reopen: async (backend) => {
      await backend.close();
      return open(dbNames.get(backend)!);
    },
    dispose: async (backends) => {
      const name = dbNames.get(backends[0]!);
      if (name) await IdbBackend.destroy(name);
    },
  };
}

const registry = new Map<string, Map<string, () => Promise<void>>>();
for (const mode of ["auto", "idb"] as const) {
  const cases = new Map<string, () => Promise<void>>();
  registry.set(mode, cases);
  const stack: string[] = [];
  defineStorageConformance(mode, harness(mode), {
    describe(name, fn) {
      stack.push(name);
      fn();
      stack.pop();
    },
    it(name, fn) {
      cases.set(`${stack[stack.length - 1]} > ${name}`, fn);
    },
  });
}

window.__conformance = {
  async run(mode, key) {
    const fn = registry.get(mode)?.get(key);
    if (!fn) throw new Error(`Unknown case: ${mode} / ${key}`);
    await fn();
  },
  async inspect(name, noteId, blobName) {
    const b = await IdbBackend.open({ name, blobs: "idb" });
    try {
      const notes = await b.list();
      const trash = await b.list({ in: "trash" });
      const ids = [...notes, ...trash].map((s) => s.id).sort();
      const records = await b.readMany(ids);
      const groups = await b.listGroups();
      const labels = await b.readVaultFile("labels.json").then(
        (r) => r.text,
        () => null,
      );
      const blob = await b.getBlob(noteId, blobName).then(
        (bytes) => Array.from(bytes),
        () => null,
      );
      const current = await b.read(noteId);
      const written = await b.write(noteId, current.text + "after upgrade\n", {
        expectedRev: current.rev,
      });
      return { notes, trash, records, groups, labels, blob, writeRev: written.rev };
    } finally {
      await b.close();
    }
  },
  async createManyWithFaults(texts, chunkSize, faults) {
    const name = `postapad-conf-faults-${Date.now().toString(36)}-${counter++}`;
    const b = await IdbBackend.open({ name, blobs: "idb" });
    const realPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      const text = (value as { text?: unknown } | null)?.text;
      if (typeof text === "string") {
        for (const [marker, kind] of Object.entries(faults)) {
          if (!text.includes(marker)) continue;
          throw kind === "quota"
            ? new DOMException("injected full disk", "QuotaExceededError")
            : new DOMException("injected failure", "DataError");
        }
      }
      return key === undefined ? realPut.call(this, value) : realPut.call(this, value, key);
    };
    try {
      const results = await b.createMany(
        texts.map((text) => ({ text })),
        { chunkSize },
      );
      IDBObjectStore.prototype.put = realPut;
      const codes = results.map((r) => (r.ok ? "ok" : r.error.code));
      const kept = new Set(
        (await b.readMany((await b.list()).map((n) => n.id))).map((r) => r?.text),
      );
      return { codes, stored: texts.filter((text) => kept.has(text)) };
    } finally {
      IDBObjectStore.prototype.put = realPut;
      await b.close();
      await IdbBackend.destroy(name);
    }
  },
  async usesOpfs() {
    const probe = await IdbBackend.open({ name: "postapad-conf-probe" });
    const result = probe.usesOpfs;
    await probe.close();
    await IdbBackend.destroy("postapad-conf-probe");
    return result;
  },
};
