// IndexedDB store of the transfers this device is receiving (`postapad-transfers`, docs/TRANSFER.md
// section 5). A transfer that was interrupted by a reload or a lost connection keeps its chunks here and
// resumes when the sender offers the same bytes again. Store `records` holds one row per transfer (keyed by
// transfer id), store `chunks` one row per chunk (key [transfer id, index], value the chunk bytes). Kept in
// its own database so a notes export, backup or purge never touches it. Every write resolves only after
// its transaction committed.
import type { TransferRecord, TransferStore } from "@postapad/protocol";

export const TRANSFER_DB = "postapad-transfers";
const RECORDS = "records";
const CHUNKS = "chunks";

function request<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB request failed"));
  });
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

/** The chunk keys of one transfer. */
const chunkRange = (tid: string): IDBKeyRange =>
  IDBKeyRange.bound([tid, 0], [tid, Number.MAX_SAFE_INTEGER]);

export function openTransferStore(dbName: string = TRANSFER_DB): TransferStore {
  let opening: Promise<IDBDatabase> | null = null;

  const db = (): Promise<IDBDatabase> => {
    opening ??= (async () => {
      const open = indexedDB.open(dbName, 1);
      open.onupgradeneeded = () => {
        const d = open.result;
        if (!d.objectStoreNames.contains(RECORDS)) d.createObjectStore(RECORDS, { keyPath: "tid" });
        if (!d.objectStoreNames.contains(CHUNKS)) d.createObjectStore(CHUNKS);
      };
      const d = await request(open);
      // Another tab upgrades or deletes the database: let go of it and open again on the next call.
      d.onversionchange = () => {
        d.close();
        opening = null;
      };
      d.onclose = () => {
        opening = null;
      };
      return d;
    })();
    opening.catch(() => {
      opening = null;
    });
    return opening;
  };

  async function tx<T>(
    stores: string[],
    mode: IDBTransactionMode,
    fn: (t: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    const t = (await db()).transaction(stores, mode);
    const done = committed(t);
    const result = await fn(t);
    await done;
    return result;
  }

  return {
    async get(tid) {
      const v = (await tx([RECORDS], "readonly", (t) =>
        request(t.objectStore(RECORDS).get(tid)),
      )) as TransferRecord | undefined;
      return v ?? null;
    },
    async put(record) {
      await tx([RECORDS], "readwrite", (t) => request(t.objectStore(RECORDS).put(record)));
    },
    list() {
      return tx([RECORDS], "readonly", (t) =>
        request(t.objectStore(RECORDS).getAll() as IDBRequest<TransferRecord[]>),
      );
    },
    async delete(tid) {
      await tx([RECORDS, CHUNKS], "readwrite", async (t) => {
        t.objectStore(RECORDS).delete(tid);
        await request(t.objectStore(CHUNKS).delete(chunkRange(tid)));
      });
    },
    async putChunk(tid, index, data) {
      // A copy: the caller may reuse its buffer, and a view could carry bytes outside the chunk.
      const copy = data.slice().buffer;
      await tx([CHUNKS], "readwrite", (t) =>
        request(t.objectStore(CHUNKS).put(copy, [tid, index])),
      );
    },
    async chunkIndexes(tid) {
      const keys = await tx([CHUNKS], "readonly", (t) =>
        request(t.objectStore(CHUNKS).getAllKeys(chunkRange(tid))),
      );
      return keys.map((k) => (k as [string, number])[1]);
    },
    async readChunks(tid) {
      const rows = await tx([CHUNKS], "readonly", (t) =>
        request(t.objectStore(CHUNKS).getAll(chunkRange(tid)) as IDBRequest<ArrayBuffer[]>),
      );
      return rows.map((b) => new Uint8Array(b));
    },
  };
}
