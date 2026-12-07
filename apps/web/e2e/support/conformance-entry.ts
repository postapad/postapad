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
  /** Writes issued after their read-write transaction yielded (must be none), and how many were checked. */
  writeOrder(): { late: string[]; transactions: number };
  /**
   * Runs storage call `op` on a prepared database once undisturbed, then once for each n with the continuation of
   * the op's n-th read delayed past the request's event (see `delayRead`). Every disturbed run must end with exactly
   * the same results, events, state and number of transactions (nothing retried) as the undisturbed one. Returns
   * how many disturbed runs happened and every difference.
   */
  lateContinuation(op: string): Promise<{ runs: number; mismatches: string[] }>;
  /** The storage calls `lateContinuation` knows. */
  operations(): string[];
}
declare global {
  interface Window {
    __conformance: Api;
  }
}

// ---- write-ordering guard ----
// Every write of a read-write transaction must be issued in the same synchronous turn as its first write: a body
// that awaits between two writes can see WebKit end its transaction in between (the continuation arrives after
// the transaction finished), and the first writes are then committed without the rest. The first write of each
// transaction queues a microtask; it runs at the first point the code yields, so any write after it is late.
const writeTurns = new WeakMap<IDBTransaction, { yielded: boolean }>();
const lateWrites: string[] = [];
let guardedTransactions = 0;
for (const name of ["put", "add", "delete", "clear"] as const) {
  const real = IDBObjectStore.prototype[name] as (...args: unknown[]) => IDBRequest;
  (IDBObjectStore.prototype as unknown as Record<string, unknown>)[name] = function (
    this: IDBObjectStore,
    ...args: unknown[]
  ) {
    const tx = this.transaction;
    const request = real.apply(this, args); // a refused write (it throws) was not issued: not counted
    if (tx.mode === "readwrite") {
      const turn = writeTurns.get(tx);
      if (!turn) {
        const fresh = { yielded: false };
        writeTurns.set(tx, fresh);
        guardedTransactions++;
        queueMicrotask(() => (fresh.yielded = true));
      } else if (turn.yielded) {
        lateWrites.push(`${name} ${this.name} (stores ${[...tx.objectStoreNames].join(",")})`);
      }
    }
    return request;
  };
}

// ---- late continuations ----
// Delays the continuation of the n-th read request of the next transaction to a later task, after its success event
// was dispatched, as WebKit does while `window.open` runs. Unless the backend keeps the transaction alive, it ends
// underneath the body (nothing else pending). Requests of later transactions are not touched.
const early = { n: 0, seen: 0, target: null as IDBTransaction | null, triggered: false };
function delayRead(request: IDBRequest, tx: IDBTransaction): void {
  if (early.n === 0) return;
  if (early.target === null) early.target = tx;
  if (early.target !== tx || ++early.seen !== early.n) return;
  early.triggered = true;
  let handler: ((this: IDBRequest, ev: Event) => unknown) | null = null;
  Object.defineProperty(request, "onsuccess", {
    configurable: true,
    get: () => handler,
    set: (fn: typeof handler) => (handler = fn),
  });
  request.addEventListener("success", (ev) => {
    setTimeout(() => handler?.call(request, ev), 0);
  });
}
for (const name of ["get", "getAll", "getAllKeys", "openCursor"] as const) {
  const real = IDBObjectStore.prototype[name] as (...args: unknown[]) => IDBRequest;
  (IDBObjectStore.prototype as unknown as Record<string, unknown>)[name] = function (
    this: IDBObjectStore,
    ...args: unknown[]
  ) {
    const request = real.apply(this, args);
    delayRead(request, this.transaction);
    return request;
  };
}
{
  const real = IDBIndex.prototype.getAll as (...args: unknown[]) => IDBRequest;
  IDBIndex.prototype.getAll = function (this: IDBIndex, ...args: unknown[]) {
    const request = real.apply(this, args);
    delayRead(request, this.objectStore.transaction);
    return request;
  } as typeof IDBIndex.prototype.getAll;
}

/** Transactions opened so far (a retried body opens one more). */
let transactionsOpened = 0;
{
  const real = IDBDatabase.prototype.transaction as (...args: unknown[]) => IDBTransaction;
  IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...args: unknown[]) {
    transactionsOpened++;
    return real.apply(this, args);
  } as typeof IDBDatabase.prototype.transaction;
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

// ---- late-continuation scenarios ----
const A = "01J0000000000000000000000A";
const B = "01J0000000000000000000000B";
const C = "01J0000000000000000000000C";
const D = "01J0000000000000000000000D";
const E = "01J0000000000000000000000E";
const noteText = (id: string, body: string): string =>
  `---\nid: ${id}\npostapad: 1\n---\n${body}\n`;
const KEEP_ONE = { keepAllDays: 0, dailyDays: 0, cap: 1 };

/** A database with notes in nested groups, a trashed note, revisions, an attachment and a vault file. */
async function prepare(b: IdbBackend): Promise<void> {
  await b.create(noteText(A, "alpha"), { group: "g/h" });
  await b.create(noteText(B, "beta"), { group: "g" });
  await b.createGroup("e");
  let rev = (await b.read(A)).rev;
  rev = (await b.write(A, noteText(A, "alpha 2"), { expectedRev: rev })).rev;
  await b.saveRevision(A, { reason: "manual" });
  await b.write(A, noteText(A, "alpha 3"), { expectedRev: rev });
  await b.saveRevision(A);
  await b.trash(B);
  await b.putBlob(A, "x.bin", new Uint8Array([1, 2, 3]));
  await b.writeVaultFile("labels.json", "{}", { expectedRev: null });
}

/** Each calls `arm` right before the call under test (preparatory reads and writes stay undisturbed). */
const operations: Record<string, (b: IdbBackend, arm: () => void) => Promise<unknown>> = {
  read: (b, arm) => (arm(), b.read(A)),
  readMany: (b, arm) => (arm(), b.readMany([A, B, C])),
  list: (b, arm) => (arm(), b.list()),
  listGroups: (b, arm) => (arm(), b.listGroups()),
  getBlob: async (b, arm) => (arm(), Array.from(await b.getBlob(A, "x.bin"))),
  listBlobs: (b, arm) => (arm(), b.listBlobs(A)),
  listRevisions: (b, arm) => (arm(), b.listRevisions(A)),
  readRevision: async (b, arm) => {
    const newest = (await b.listRevisions(A)).revisions[0]!;
    arm();
    return b.readRevision(A, newest.id);
  },
  readVaultFile: (b, arm) => (arm(), b.readVaultFile("labels.json")),
  create: (b, arm) => (arm(), b.create(noteText(C, "gamma"), { group: "k/l" })),
  createMany: (b, arm) => (
    arm(),
    b.createMany(
      [
        { text: noteText(C, "gamma"), group: "k" },
        { text: noteText(D, "delta"), group: "g/h/i" },
      ],
      { chunkSize: 10 },
    )
  ),
  write: async (b, arm) => {
    const expectedRev = (await b.read(A)).rev;
    arm();
    return b.write(A, noteText(A, "alpha 4"), { expectedRev });
  },
  move: (b, arm) => (arm(), b.move(A, "m/n")),
  trash: (b, arm) => (arm(), b.trash(A)),
  restore: (b, arm) => (arm(), b.restore(B)),
  purge: (b, arm) => (arm(), b.purge(B)),
  saveRevision: async (b, arm) => {
    await b.write(A, noteText(A, "alpha 4"), { expectedRev: (await b.read(A)).rev });
    arm();
    return b.saveRevision(A, { retention: KEEP_ONE });
  },
  restoreRevision: async (b, arm) => {
    const oldest = (await b.listRevisions(A)).revisions.at(-1)!;
    const expectedRev = (await b.read(A)).rev;
    arm();
    return b.restoreRevision(A, oldest.id, { expectedRev, retention: KEEP_ONE });
  },
  createGroup: (b, arm) => (arm(), b.createGroup("z/y")),
  renameGroup: (b, arm) => (arm(), b.renameGroup("g", "q/g")),
  deleteGroup: (b, arm) => (arm(), b.deleteGroup("e")),
  trashGroup: (b, arm) => (arm(), b.trashGroup("g")),
  putBlob: (b, arm) => (arm(), b.putBlob(A, "y.bin", new Uint8Array([4, 5]))),
  trashBlob: (b, arm) => (arm(), b.trashBlob(A, "x.bin")),
  writeVaultFile: async (b, arm) => {
    const expectedRev = (await b.readVaultFile("labels.json")).rev;
    arm();
    return b.writeVaultFile("labels.json", '{"a":1}', { expectedRev });
  },
};

/** Everything a backend shows, plus the rev the next write gets (the rev counter). */
async function snapshot(b: IdbBackend): Promise<unknown> {
  const notes = await b.list();
  const trash = await b.list({ in: "trash" });
  const ids = [...notes, ...trash].map((n) => n.id).sort();
  const texts = await b.readMany(ids);
  const revisions: unknown[] = [];
  for (const id of ids) {
    const history = await b.listRevisions(id);
    const bodies = [];
    for (const r of history.revisions) bodies.push((await b.readRevision(id, r.id)).text);
    revisions.push({ id, history, bodies });
  }
  const blobs = ids.some((id) => id === A) ? await b.listBlobs(A, { includeTrashed: true }) : null;
  const vault = await b.readVaultFile("labels.json");
  const next = await b.create(noteText(E, "probe"));
  return { notes, trash, texts, groups: await b.listGroups(), revisions, blobs, vault, next };
}

/** Prepares a fresh database, runs `op` with its `n`-th read delayed (0: none), returns what came out. */
async function scenario(op: string, n: number): Promise<{ out: string; triggered: boolean }> {
  const name = `postapad-conf-early-${Date.now().toString(36)}-${counter++}`;
  const b = await IdbBackend.open({ name, blobs: "idb", now: () => 1_000_000 });
  try {
    await prepare(b);
    const events: unknown[] = [];
    const stop = b.watch((e) => events.push(e));
    Object.assign(early, { n: 0, seen: 0, target: null, triggered: false });
    const opened = transactionsOpened;
    let result: unknown;
    try {
      result = await operations[op]!(b, () => (early.n = n));
    } catch (error) {
      result = { threw: String(error) };
    } finally {
      early.n = 0;
    }
    const transactions = transactionsOpened - opened;
    stop();
    const out = JSON.stringify({ result, events, transactions, state: await snapshot(b) });
    return { out, triggered: early.triggered };
  } finally {
    await b.close();
    await IdbBackend.destroy(name);
  }
}

/** The parts of two `scenario` outputs that differ, shortened. */
function differences(got: string, want: string): string {
  type Out = Record<string, unknown> & { state: Record<string, unknown> };
  const g = JSON.parse(got) as Out;
  const w = JSON.parse(want) as Out;
  const short = (v: unknown): string => JSON.stringify(v).slice(0, 240);
  const out: string[] = [];
  for (const key of ["result", "events", "transactions"]) {
    if (JSON.stringify(g[key]) !== JSON.stringify(w[key]))
      out.push(`${key}: ${short(g[key])} (expected ${short(w[key])})`);
  }
  for (const key of Object.keys(w.state)) {
    if (JSON.stringify(g.state[key]) !== JSON.stringify(w.state[key]))
      out.push(`state.${key}: ${short(g.state[key])} (expected ${short(w.state[key])})`);
  }
  return out.join("; ");
}

window.__conformance = {
  writeOrder: () => ({ late: [...lateWrites], transactions: guardedTransactions }),
  operations: () => Object.keys(operations),
  async lateContinuation(op) {
    if (!(op in operations)) throw new Error(`Unknown operation: ${op}`);
    const base = await scenario(op, 0);
    const mismatches: string[] = [];
    let runs = 0;
    for (let n = 1; n <= 40; n++) {
      const run = await scenario(op, n);
      if (!run.triggered) break;
      runs++;
      if (run.out !== base.out) mismatches.push(`read ${n}: ${differences(run.out, base.out)}`);
    }
    return { runs, mismatches };
  },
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
