import { QrError } from "./errors";
import { blockIndices, xorInto } from "./fountain";
import { crc32 } from "./hash";
import { QR_DEFAULT_MAX_INFLATED_BYTES, type QrCompression } from "./compression";
import { FLAG_DEFLATED, frameFromText, type QrFrame } from "./frame";

/** Distinct frames a receiver takes per source block (plus slack) before it refuses more. */
const QR_MAX_SEEN_PER_BLOCK = 16;
const QR_MAX_SEEN_SLACK = 1024;

export type AddResult =
  | { kind: "accepted"; known: number; k: number }
  | { kind: "done" }
  | { kind: "duplicate" }
  | { kind: "other-transfer" }
  | { kind: "rejected"; reason: string };

interface Row {
  /** Bit i set: source block i takes part. The pivot is the lowest set bit. */
  bits: Uint32Array;
  data: Uint8Array;
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Incremental GF(2) elimination decoder (a peeling decoder needs ~50 % more frames at k = 128..512). Feed it scanned frame texts in any order, with duplicates and losses. Never throws on bad input. */
export class QrReceiver {
  private tid: Uint8Array | null = null;
  private k = 0;
  private flags = 0;
  private payloadLen = 0;
  private payloadCrc = 0;
  private blockSize = 0;
  private rows: (Row | undefined)[] = [];
  private rank = 0;
  private seen = new Set<number>();
  private result: Uint8Array | null = null;
  private failed = false;

  get done(): boolean {
    return this.result !== null;
  }
  /** Independent equations gathered / k (it reaches 1 exactly when decoding is possible), or 0 before the first valid frame. */
  get progress(): number {
    return this.k === 0 ? 0 : this.rank / this.k;
  }
  /** Independent equations gathered so far (<= k). */
  get blocksKnown(): number {
    return this.rank;
  }
  get blocksTotal(): number {
    return this.k;
  }
  get transferId(): Uint8Array | null {
    return this.tid?.slice() ?? null;
  }
  /** True when all blocks arrived but the payload checksum failed (corrupted or tampered transfer). */
  get hasFailed(): boolean {
    return this.failed;
  }
  /** Payload exactly as sent (possibly deflated; see `deflated`). Null until done. */
  get payload(): Uint8Array | null {
    return this.result?.slice() ?? null;
  }
  get deflated(): boolean {
    return (this.flags & FLAG_DEFLATED) !== 0;
  }
  get flagBits(): number {
    return this.flags;
  }

  add(text: string): AddResult {
    let frame: QrFrame;
    try {
      frame = frameFromText(text.trim());
    } catch (e) {
      return { kind: "rejected", reason: e instanceof QrError ? e.message : "invalid frame" };
    }
    return this.addFrame(frame);
  }

  addFrame(f: QrFrame): AddResult {
    if (this.failed) return { kind: "rejected", reason: "payload checksum failed" };
    if (this.tid === null) {
      this.tid = f.transferId.slice();
      this.k = f.k;
      this.flags = f.flags;
      this.payloadLen = f.payloadLen;
      this.payloadCrc = f.payloadCrc32;
      this.blockSize = f.block.length;
      this.rows = new Array<Row | undefined>(f.k).fill(undefined);
    } else if (!sameBytes(this.tid, f.transferId)) {
      return { kind: "other-transfer" };
    } else if (
      f.k !== this.k ||
      f.flags !== this.flags ||
      f.payloadLen !== this.payloadLen ||
      f.payloadCrc32 !== this.payloadCrc ||
      f.block.length !== this.blockSize
    ) {
      return { kind: "rejected", reason: "frame disagrees with its transfer" };
    }
    if (this.result) return { kind: "duplicate" };
    if (this.seen.has(f.seq)) return { kind: "duplicate" };
    // A real transfer needs about k frames; crafted ones with endless fresh sequence numbers must not grow memory.
    if (this.seen.size >= QR_MAX_SEEN_PER_BLOCK * this.k + QR_MAX_SEEN_SLACK)
      return { kind: "rejected", reason: "too many frames for this transfer" };
    this.seen.add(f.seq);

    const bits = new Uint32Array((this.k + 31) >>> 5);
    for (const i of blockIndices(this.tid, this.k, f.seq))
      bits[i >>> 5] = (bits[i >>> 5]! | (1 << (i & 31))) >>> 0;
    this.insert(bits, f.block.slice());
    if (this.rank === this.k) return this.finish();
    return { kind: "accepted", known: this.rank, k: this.k };
  }

  /** Reduces the equation against the stored pivots; stores it when it is independent. */
  private insert(bits: Uint32Array, data: Uint8Array): void {
    for (let w = 0; w < bits.length;) {
      const word = bits[w]!;
      if (word === 0) {
        w++;
        continue;
      }
      const pivot = (w << 5) + (31 - Math.clz32(word & -word));
      const row = this.rows[pivot];
      if (!row) {
        this.rows[pivot] = { bits, data };
        this.rank++;
        return;
      }
      for (let i = w; i < bits.length; i++) bits[i] = (bits[i]! ^ row.bits[i]!) >>> 0;
      xorInto(data, row.data);
    }
  }

  private finish(): AddResult {
    // Back-substitution: row p holds block p XOR some blocks above p, so go from the last pivot down.
    const blocks: Uint8Array[] = new Array<Uint8Array>(this.k);
    for (let p = this.k - 1; p >= 0; p--) {
      const row = this.rows[p]!;
      const data = row.data;
      for (let q = p + 1; q < this.k; q++) {
        if (row.bits[q >>> 5]! & (1 << (q & 31))) xorInto(data, blocks[q]!);
      }
      blocks[p] = data;
    }
    const all = new Uint8Array(this.k * this.blockSize);
    blocks.forEach((b, i) => all.set(b, i * this.blockSize));
    const payload = all.slice(0, this.payloadLen);
    if (crc32(payload) !== this.payloadCrc) {
      this.failed = true;
      return { kind: "rejected", reason: "payload checksum failed" };
    }
    this.result = payload;
    this.rows = [];
    return { kind: "done" };
  }
}

/** Reverses packPayload on the receiving side. Throws QrError on a bad stream or when the output exceeds the cap. */
export async function unpackPayload(
  payload: Uint8Array,
  flags: number,
  compression: QrCompression | null,
  maxInflatedBytes: number = QR_DEFAULT_MAX_INFLATED_BYTES,
): Promise<Uint8Array> {
  if ((flags & FLAG_DEFLATED) === 0) return payload;
  if (!compression) throw new QrError("compression", "this device cannot decompress the transfer");
  return compression.inflateRaw(payload, maxInflatedBytes);
}
