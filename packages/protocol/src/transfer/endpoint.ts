// One end of the "transfer" channel: sends byte strings to the peer and receives them, in both
// directions at once. No DOM, no timers: it reacts to channel messages and to the promises of
// `Channel.send`. Resuming after a reload works through the store: the sender offers the same bytes
// again (same transfer id) and the receiver answers with the chunks it still holds.
// Contract: docs/TRANSFER.md.

import type { Channel, Off } from "../transport";
import { reportListenerError } from "../session/secure";
import {
  CANCEL_BAD_OFFER,
  CANCEL_CANCELED,
  CANCEL_DECLINED,
  CANCEL_FAILED,
  CHUNK_SIZE_DEFAULT,
  DONE_HASH_MISMATCH,
  DONE_VERIFIED,
  RANGES_MAX,
  TRANSFER_ID_LEN,
  type ChunkRange,
  type TransferMessage,
  chunkCount,
  chunkLength,
  decodeTransferMessage,
  encodeTransferMessage,
  missingIndexes,
  toRanges,
  validGeometry,
} from "./wire";
import type { TransferRecord, TransferStore } from "./store";

export type TransferErrorCode =
  /** The receiver (or its user) said no. */
  | "declined"
  /** The other side canceled. */
  | "canceled"
  /** The receiver refused the offer (too large, bad geometry). */
  | "rejected"
  /** The receiver could not store the data. */
  | "failed"
  /** The receiver's SHA-256 of the assembled bytes differed. */
  | "hash-mismatch"
  /** The session closed before the transfer finished; send the same bytes again to resume. */
  | "session-closed";

export class TransferError extends Error {
  constructor(readonly code: TransferErrorCode) {
    super(code);
    this.name = "TransferError";
  }
}

/** What the receiver's user is asked about. */
export interface IncomingOffer {
  tid: string;
  name: string;
  size: number;
  sha256: string;
}

/** A transfer that arrived whole and matched its SHA-256: the only thing handed to import. */
export interface CompletedTransfer {
  tid: string;
  name: string;
  size: number;
  sha256: string;
  bytes: Uint8Array;
}

export interface TransferProgress {
  tid: string;
  direction: "send" | "receive";
  /** Chunks confirmed so far and in total. */
  done: number;
  total: number;
}

export interface TransferEndpointOptions {
  channel: Channel;
  store: TransferStore;
  /** Fingerprint of the peer device. A stored partial is resumed only with the same peer. */
  peer: string;
  sha256(data: Uint8Array): Promise<Uint8Array>;
  /** Decides on an offer that is not a resume of a stored partial. Default: decline. */
  onOffer?(offer: IncomingOffer): boolean | Promise<boolean>;
  /** Called once the bytes are verified. The record stays in the store until `release`. */
  onComplete?(transfer: CompletedTransfer): void | Promise<void>;
  onProgress?(progress: TransferProgress): void;
  /** A receive ended without bytes (the sender canceled, the hash differed, storage failed). */
  onFailed?(failure: { tid: string; code: TransferErrorCode }): void;
  /** Asked before the user is: false when `size` bytes would not fit in storage (the offer is refused at once). */
  canFit?(size: number): boolean | Promise<boolean>;
  /** Largest offer accepted, in bytes. Default 512 MiB. */
  maxSize?: number;
  /** Chunk messages in flight on the sender side. Default 16. */
  window?: number;
  /** The receiver reports `have` after this many new chunks. Default 64. */
  haveEvery?: number;
  /** Milliseconds since the epoch, for new records. Default `Date.now`. */
  now?(): number;
}

export interface OutgoingTransfer {
  readonly tid: string;
  /** Resolves when the receiver verified the bytes; rejects with `TransferError`. */
  readonly done: Promise<void>;
  /** Stops sending and tells the receiver to drop what it has (a user action). */
  cancel(): void;
}

export interface SendOptions {
  name: string;
  /** Data bytes per chunk, 1 to 16,235. Resuming needs the same value. */
  chunkSize?: number;
}

const DEFAULT_MAX_SIZE = 512 * 1024 * 1024;

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (h: string): Uint8Array =>
  Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));

interface Outgoing {
  tid: string;
  data: Uint8Array;
  chunkSize: number;
  count: number;
  /** Increases whenever a new sending pass starts; an older pass stops when it sees a newer one. */
  gen: number;
  /** Sending passes started (the id suffix of chunk messages). */
  rounds: number;
  running: boolean;
  confirmed: number;
  finished: boolean;
  handle: OutgoingTransfer;
  resolve(): void;
  reject(e: TransferError): void;
}

interface Incoming {
  record: TransferRecord;
  count: number;
  have: Set<number>;
  sinceHave: number;
  verifying: boolean;
}

export class TransferEndpoint {
  private readonly out = new Map<string, Outgoing>();
  private readonly inc = new Map<string, Incoming>();
  private readonly off: Off;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly o: TransferEndpointOptions) {
    this.off = o.channel.onMessage((m) => {
      this.queue = this.queue.then(() => this.receive(m)).catch(reportListenerError);
    });
  }

  /**
   * Offers `data` to the peer and sends it. The transfer id is the start of the SHA-256 of `data`, so
   * sending the same bytes again (after a reload, on a new session) resumes where the receiver stopped.
   */
  async send(data: Uint8Array, options: SendOptions): Promise<OutgoingTransfer> {
    const chunkSize = options.chunkSize ?? CHUNK_SIZE_DEFAULT;
    if (!validGeometry(data.length, chunkSize)) throw new RangeError("bad transfer size");
    const sha = await this.o.sha256(data);
    const tidBytes = sha.slice(0, TRANSFER_ID_LEN);
    const tid = hex(tidBytes);
    const existing = this.out.get(tid);
    if (existing && !existing.finished) return existing.handle;
    let resolve!: () => void;
    let reject!: (e: TransferError) => void;
    const done = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    done.catch(() => undefined);
    const out: Outgoing = {
      tid,
      data,
      chunkSize,
      count: chunkCount(data.length, chunkSize),
      gen: 0,
      rounds: 0,
      running: false,
      confirmed: 0,
      finished: false,
      resolve,
      reject,
      handle: { tid, done, cancel: () => this.cancelOut(out) },
    };
    this.out.set(tid, out);
    if (this.closed) {
      this.failOut(out, "session-closed");
      return out.handle;
    }
    this.post(
      { t: "offer", tid: tidBytes, size: data.length, chunkSize, sha256: sha, name: options.name },
      out,
    );
    return out.handle;
  }

  /** The receiver's user gives up: drops the partial and tells the sender. */
  async cancel(tid: string): Promise<void> {
    const had = this.inc.delete(tid);
    const rec = await this.o.store.get(tid);
    if (rec?.state === "receiving") await this.o.store.delete(tid);
    if (had || rec?.state === "receiving")
      this.sendControl({ t: "cancel", tid: unhex(tid), reason: CANCEL_CANCELED });
  }

  /** Removes a verified transfer after the import took it. */
  async release(tid: string): Promise<void> {
    this.inc.delete(tid);
    await this.o.store.delete(tid);
  }

  /** Stored partial and verified-but-unreleased transfers (for a progress list after a reload). */
  pending(): Promise<TransferRecord[]> {
    return this.o.store.list();
  }

  /** Stops listening and fails every running send with `session-closed`. Wire it to the session's close. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.off();
    for (const out of [...this.out.values()]) this.failOut(out, "session-closed");
    this.inc.clear();
  }

  // ---- sender side ----

  private post(m: TransferMessage, out: Outgoing): void {
    this.o.channel.send(encodeTransferMessage(m)).catch(() => this.failOut(out, "session-closed"));
  }

  private sendControl(m: TransferMessage): void {
    this.o.channel.send(encodeTransferMessage(m)).catch(() => undefined);
  }

  private failOut(out: Outgoing, code: TransferErrorCode): void {
    if (out.finished) return;
    out.finished = true;
    out.gen++;
    out.reject(new TransferError(code));
  }

  private cancelOut(out: Outgoing): void {
    if (out.finished) return;
    this.sendControl({ t: "cancel", tid: unhex(out.tid), reason: CANCEL_CANCELED });
    this.failOut(out, "canceled");
  }

  private startRound(out: Outgoing, have: ChunkRange[]): void {
    if (out.finished) return;
    out.rounds++;
    const gen = ++out.gen;
    const missing = missingIndexes(out.count, have);
    out.confirmed = out.count - missing.length;
    this.progress(out.tid, "send", out.confirmed, out.count);
    void this.runRound(out, gen, out.rounds, missing);
  }

  private async runRound(out: Outgoing, gen: number, round: number, list: number[]): Promise<void> {
    out.running = true;
    const window = this.o.window ?? 16;
    const inflight = new Set<Promise<void>>();
    try {
      let next = 0;
      while (next < list.length && out.gen === gen) {
        while (inflight.size < window && next < list.length) {
          const index = list[next++]!;
          const start = index * out.chunkSize;
          const data = out.data.subarray(
            start,
            start + chunkLength(out.data.length, out.chunkSize, index),
          );
          const msg = encodeTransferMessage({ t: "chunk", tid: unhex(out.tid), index, data });
          const p: Promise<void> = this.o.channel
            .send(msg, { id: `${out.tid}:${index}.${round}` })
            .then(() => {
              inflight.delete(p);
              if (out.gen === gen) {
                out.confirmed++;
                this.progress(out.tid, "send", out.confirmed, out.count);
              }
            });
          p.catch(() => undefined);
          inflight.add(p);
        }
        await Promise.race(inflight);
      }
      await Promise.all(inflight);
    } catch {
      this.failOut(out, "session-closed");
    } finally {
      if (out.gen === gen) out.running = false;
    }
  }

  // ---- messages ----

  private async receive(raw: Uint8Array): Promise<void> {
    let m: TransferMessage;
    try {
      m = decodeTransferMessage(raw);
    } catch {
      return;
    }
    const tid = hex(m.tid);
    switch (m.t) {
      case "offer":
        return this.onOfferMessage(tid, m);
      case "chunk":
        return this.onChunk(tid, m.index, m.data);
      case "accept": {
        const out = this.out.get(tid);
        if (out && !out.finished) this.startRound(out, m.have);
        return;
      }
      case "have":
        // Progress report of the receiver. Delivery inside a session is reliable, so a sender never
        // resends because of it: only `accept` (after an offer) says what to send.
        return;
      case "done": {
        const out = this.out.get(tid);
        if (!out || out.finished) return;
        if (m.status === DONE_VERIFIED) {
          out.finished = true;
          out.gen++;
          this.progress(tid, "send", out.count, out.count);
          out.resolve();
        } else this.failOut(out, "hash-mismatch");
        return;
      }
      case "cancel": {
        const out = this.out.get(tid);
        if (out && !out.finished) {
          const code: TransferErrorCode =
            m.reason === CANCEL_DECLINED
              ? "declined"
              : m.reason === CANCEL_BAD_OFFER
                ? "rejected"
                : m.reason === CANCEL_FAILED
                  ? "failed"
                  : "canceled";
          this.failOut(out, code);
        }
        // The sender canceled a transfer we receive: its user asked, so the partial goes.
        if (this.inc.delete(tid)) {
          await this.o.store.delete(tid);
          this.failed(tid, "canceled");
        }
        return;
      }
    }
  }

  // ---- receiver side ----

  private async onOfferMessage(
    tid: string,
    m: Extract<TransferMessage, { t: "offer" }>,
  ): Promise<void> {
    const tidBytes = m.tid;
    const known = this.inc.get(tid);
    if (known) {
      this.sendControl({ t: "accept", tid: tidBytes, have: this.haveRanges(known) });
      return;
    }
    if (m.size > (this.o.maxSize ?? DEFAULT_MAX_SIZE)) {
      this.sendControl({ t: "cancel", tid: tidBytes, reason: CANCEL_BAD_OFFER });
      return;
    }
    const sha = hex(m.sha256);
    // Validate the offer before touching anything stored: an offer that does not add up never deletes a record.
    if (tid !== sha.slice(0, TRANSFER_ID_LEN * 2)) {
      this.sendControl({ t: "cancel", tid: tidBytes, reason: CANCEL_BAD_OFFER });
      return;
    }
    const stored = await this.o.store.get(tid);
    if (stored) {
      if (stored.state === "verified") {
        if (stored.sha256 === sha && stored.size === m.size) {
          // These very bytes are already here (maybe from another device): nothing to receive, nothing replaced.
          this.sendControl({ t: "done", tid: tidBytes, status: DONE_VERIFIED });
          if (stored.peer === this.o.peer) await this.complete(stored);
          return;
        }
        this.sendControl({ t: "cancel", tid: tidBytes, reason: CANCEL_BAD_OFFER });
        return;
      }
      const same =
        stored.peer === this.o.peer &&
        stored.size === m.size &&
        stored.chunkSize === m.chunkSize &&
        stored.sha256 === sha;
      // Only an unfinished partial is replaced (it holds nothing the user has seen); a verified record never is.
      if (!same) await this.o.store.delete(tid);
      else {
        const inc: Incoming = {
          record: stored,
          count: chunkCount(m.size, m.chunkSize),
          have: new Set(await this.o.store.chunkIndexes(tid)),
          sinceHave: 0,
          verifying: false,
        };
        this.inc.set(tid, inc);
        this.sendControl({ t: "accept", tid: tidBytes, have: this.haveRanges(inc) });
        this.progress(tid, "receive", inc.have.size, inc.count);
        if (inc.have.size === inc.count) await this.verify(tid, inc);
        return;
      }
    }
    let fits = true;
    try {
      fits = (await this.o.canFit?.(m.size)) ?? true;
    } catch (e) {
      reportListenerError(e);
    }
    if (!fits) {
      this.sendControl({ t: "cancel", tid: tidBytes, reason: CANCEL_FAILED });
      this.failed(tid, "failed");
      return;
    }
    let ok = false;
    try {
      ok = (await this.o.onOffer?.({ tid, name: m.name, size: m.size, sha256: sha })) ?? false;
    } catch (e) {
      reportListenerError(e);
    }
    if (!ok) {
      this.sendControl({ t: "cancel", tid: tidBytes, reason: CANCEL_DECLINED });
      return;
    }
    const record: TransferRecord = {
      tid,
      peer: this.o.peer,
      name: m.name,
      size: m.size,
      chunkSize: m.chunkSize,
      sha256: sha,
      state: "receiving",
      createdAt: (this.o.now ?? Date.now)(),
    };
    try {
      await this.o.store.put(record);
    } catch {
      this.sendControl({ t: "cancel", tid: tidBytes, reason: CANCEL_FAILED });
      this.failed(tid, "failed");
      return;
    }
    const inc: Incoming = {
      record,
      count: chunkCount(m.size, m.chunkSize),
      have: new Set(),
      sinceHave: 0,
      verifying: false,
    };
    this.inc.set(tid, inc);
    this.sendControl({ t: "accept", tid: tidBytes, have: [] });
    this.progress(tid, "receive", 0, inc.count);
  }

  private haveRanges(inc: Incoming): ChunkRange[] {
    return toRanges(inc.have).slice(0, RANGES_MAX);
  }

  private async onChunk(tid: string, index: number, data: Uint8Array): Promise<void> {
    const inc = this.inc.get(tid);
    if (!inc || inc.verifying) return;
    const { size, chunkSize } = inc.record;
    if (index >= inc.count || data.length !== chunkLength(size, chunkSize, index)) return;
    if (inc.have.has(index)) return;
    try {
      await this.o.store.putChunk(tid, index, data);
    } catch {
      this.inc.delete(tid);
      this.sendControl({ t: "cancel", tid: unhex(tid), reason: CANCEL_FAILED });
      this.failed(tid, "failed");
      return;
    }
    inc.have.add(index);
    inc.sinceHave++;
    this.progress(tid, "receive", inc.have.size, inc.count);
    if (inc.have.size === inc.count) {
      await this.verify(tid, inc);
    } else if (inc.sinceHave >= (this.o.haveEvery ?? 64)) {
      inc.sinceHave = 0;
      this.sendControl({ t: "have", tid: unhex(tid), have: this.haveRanges(inc) });
    }
  }

  /** Assembles the chunks and hands the bytes on only when their SHA-256 equals the offered one. */
  private async verify(tid: string, inc: Incoming): Promise<void> {
    inc.verifying = true;
    const bytes = join(await this.o.store.readChunks(tid), inc.record.size);
    const ok = bytes !== null && hex(await this.o.sha256(bytes)) === inc.record.sha256;
    if (!ok) {
      this.inc.delete(tid);
      await this.o.store.delete(tid);
      this.sendControl({ t: "done", tid: unhex(tid), status: DONE_HASH_MISMATCH });
      this.failed(tid, "hash-mismatch");
      return;
    }
    inc.record = { ...inc.record, state: "verified" };
    await this.o.store.put(inc.record);
    this.inc.delete(tid);
    this.sendControl({ t: "done", tid: unhex(tid), status: DONE_VERIFIED });
    await this.complete(inc.record, bytes);
  }

  private async complete(record: TransferRecord, known?: Uint8Array): Promise<void> {
    const bytes = known ?? join(await this.o.store.readChunks(record.tid), record.size);
    if (!bytes) return;
    this.progress(
      record.tid,
      "receive",
      chunkCount(record.size, record.chunkSize),
      chunkCount(record.size, record.chunkSize),
    );
    try {
      await this.o.onComplete?.({
        tid: record.tid,
        name: record.name,
        size: record.size,
        sha256: record.sha256,
        bytes,
      });
    } catch (e) {
      reportListenerError(e);
    }
  }

  private progress(tid: string, direction: "send" | "receive", done: number, total: number): void {
    try {
      this.o.onProgress?.({ tid, direction, done, total });
    } catch (e) {
      reportListenerError(e);
    }
  }

  private failed(tid: string, code: TransferErrorCode): void {
    try {
      this.o.onFailed?.({ tid, code });
    } catch (e) {
      reportListenerError(e);
    }
  }
}

/** Concatenates chunks; null when the total is not `size`. */
function join(chunks: Uint8Array[], size: number): Uint8Array | null {
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    if (at + c.length > size) return null;
    out.set(c, at);
    at += c.length;
  }
  return at === size ? out : null;
}
