// What a receiver keeps between reloads. The core only needs this interface; the web app implements it
// with IndexedDB (`postapad-transfers`) and tests with `MemoryTransferStore`. Contract: docs/TRANSFER.md.

export type TransferState = "receiving" | "verified";

export interface TransferRecord {
  /** Transfer id, 32 lower-case hex characters. */
  tid: string;
  /** Fingerprint of the peer device that sends it; a record is only resumed with the same peer. */
  peer: string;
  name: string;
  size: number;
  chunkSize: number;
  /** SHA-256 of the whole content, 64 lower-case hex characters. */
  sha256: string;
  /** `receiving`: chunks are still missing. `verified`: all chunks are here and the hash matched; kept until `release`. */
  state: TransferState;
  /** Milliseconds since the epoch. */
  createdAt: number;
}

export interface TransferStore {
  get(tid: string): Promise<TransferRecord | null>;
  /** Creates or replaces the record. */
  put(record: TransferRecord): Promise<void>;
  list(): Promise<TransferRecord[]>;
  /** Removes the record and every chunk of it. Unknown ids are fine. */
  delete(tid: string): Promise<void>;
  /** Stores a chunk durably before resolving; storing an index again replaces it. */
  putChunk(tid: string, index: number, data: Uint8Array): Promise<void>;
  /** Indexes of stored chunks, ascending. */
  chunkIndexes(tid: string): Promise<number[]>;
  /** Every stored chunk in index order. */
  readChunks(tid: string): Promise<Uint8Array[]>;
}

/** A store in memory. Tests use two instances of it over one `Map` to model a reload. */
export class MemoryTransferStore implements TransferStore {
  constructor(
    private readonly records = new Map<string, TransferRecord>(),
    private readonly chunks = new Map<string, Map<number, Uint8Array>>(),
  ) {}

  /** A second store over the same data, as a reload would see it. */
  reopen(): MemoryTransferStore {
    return new MemoryTransferStore(this.records, this.chunks);
  }

  get(tid: string): Promise<TransferRecord | null> {
    const r = this.records.get(tid);
    return Promise.resolve(r ? { ...r } : null);
  }

  put(record: TransferRecord): Promise<void> {
    this.records.set(record.tid, { ...record });
    return Promise.resolve();
  }

  list(): Promise<TransferRecord[]> {
    return Promise.resolve([...this.records.values()].map((r) => ({ ...r })));
  }

  delete(tid: string): Promise<void> {
    this.records.delete(tid);
    this.chunks.delete(tid);
    return Promise.resolve();
  }

  putChunk(tid: string, index: number, data: Uint8Array): Promise<void> {
    let m = this.chunks.get(tid);
    if (!m) this.chunks.set(tid, (m = new Map<number, Uint8Array>()));
    m.set(index, data.slice());
    return Promise.resolve();
  }

  chunkIndexes(tid: string): Promise<number[]> {
    return Promise.resolve([...(this.chunks.get(tid)?.keys() ?? [])].sort((a, b) => a - b));
  }

  readChunks(tid: string): Promise<Uint8Array[]> {
    const m = this.chunks.get(tid);
    const out = m ? [...m.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v.slice()) : [];
    return Promise.resolve(out);
  }
}
