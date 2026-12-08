// Transfer wire format: the messages of the "transfer" channel of a session.
// Contract: docs/TRANSFER.md. Fixtures: fixtures/transfer/wire.json (run by every implementation).

import { MESSAGE_MAX } from "../session/wire";

/** Name of the session channel that carries transfers. */
export const TRANSFER_CHANNEL = "transfer";
/** Bytes of a transfer id: the first 16 bytes of the SHA-256 of the transferred bytes. */
export const TRANSFER_ID_LEN = 16;
/** Largest chunk message header: type, transfer id, chunk index. */
export const CHUNK_HEADER = 1 + TRANSFER_ID_LEN + 4;
/** Most data bytes one chunk carries (a channel message is at most 16,256 bytes). */
export const CHUNK_DATA_MAX = MESSAGE_MAX - CHUNK_HEADER;
/** Chunk size senders use unless told otherwise. */
export const CHUNK_SIZE_DEFAULT = 16000;
/** Most ranges in one `accept` or `have`. */
export const RANGES_MAX = 1024;
/** Longest offered name in UTF-8 bytes. */
export const NAME_MAX = 255;
/** Largest transfer: 2^48 - 1 bytes. */
export const SIZE_MAX = 2 ** 48 - 1;
/** Most chunks in one transfer. */
export const CHUNKS_MAX = 0xffffffff;

const T_OFFER = 0x01;
const T_ACCEPT = 0x02;
const T_CHUNK = 0x03;
const T_HAVE = 0x04;
const T_DONE = 0x05;
const T_CANCEL = 0x06;

/** `done` status: the receiver verified the SHA-256 and holds the bytes. */
export const DONE_VERIFIED = 0;
/** `done` status: the assembled bytes did not match; the receiver dropped them. */
export const DONE_HASH_MISMATCH = 1;

/** `cancel` reasons. */
export const CANCEL_DECLINED = 0;
export const CANCEL_CANCELED = 1;
export const CANCEL_BAD_OFFER = 2;
export const CANCEL_FAILED = 3;

/** A half-open range of chunk indexes: `start` included, `end` excluded. */
export interface ChunkRange {
  start: number;
  end: number;
}

export interface Offer {
  tid: Uint8Array;
  size: number;
  chunkSize: number;
  sha256: Uint8Array;
  name: string;
}

export type TransferMessage =
  | ({ t: "offer" } & Offer)
  | { t: "accept"; tid: Uint8Array; have: ChunkRange[] }
  | { t: "chunk"; tid: Uint8Array; index: number; data: Uint8Array }
  | { t: "have"; tid: Uint8Array; have: ChunkRange[] }
  | { t: "done"; tid: Uint8Array; status: number }
  | { t: "cancel"; tid: Uint8Array; reason: number };

export type TransferWireErrorCode =
  "bad-message" | "unknown-type" | "bad-ranges" | "bad-name" | "bad-offer" | "too-large";

/** A message that cannot be decoded or encoded. The message is the code; it never contains content. */
export class TransferWireError extends Error {
  constructor(readonly code: TransferWireErrorCode) {
    super(code);
    this.name = "TransferWireError";
  }
}

const fail = (code: TransferWireErrorCode): never => {
  throw new TransferWireError(code);
};

/** Number of chunks of a transfer of `size` bytes cut into `chunkSize` pieces. */
export function chunkCount(size: number, chunkSize: number): number {
  return Math.ceil(size / chunkSize);
}

/** Data bytes chunk `index` carries: `chunkSize`, except the last one. */
export function chunkLength(size: number, chunkSize: number, index: number): number {
  return Math.min(chunkSize, size - index * chunkSize);
}

/** True when size, chunk size and chunk count are inside the limits of the format. */
export function validGeometry(size: number, chunkSize: number): boolean {
  return (
    Number.isInteger(size) &&
    Number.isInteger(chunkSize) &&
    size >= 1 &&
    size <= SIZE_MAX &&
    chunkSize >= 1 &&
    chunkSize <= CHUNK_DATA_MAX &&
    chunkCount(size, chunkSize) <= CHUNKS_MAX
  );
}

/** Canonical ranges of a set of chunk indexes: ascending, merged, no empty or touching ranges. */
export function toRanges(indexes: Iterable<number>): ChunkRange[] {
  const sorted = [...new Set(indexes)].sort((a, b) => a - b);
  const out: ChunkRange[] = [];
  for (const i of sorted) {
    const last = out[out.length - 1];
    if (last?.end === i) last.end = i + 1;
    else out.push({ start: i, end: i + 1 });
  }
  return out;
}

/** The indexes in `[0, count)` that `ranges` do not cover, ascending. */
export function missingIndexes(count: number, ranges: readonly ChunkRange[]): number[] {
  const out: number[] = [];
  let next = 0;
  for (const r of ranges) {
    for (; next < Math.min(r.start, count); next++) out.push(next);
    next = Math.max(next, r.end);
  }
  for (; next < count; next++) out.push(next);
  return out;
}

class Writer {
  private parts: number[] = [];
  u8(v: number): this {
    this.parts.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v >>> 8).u8(v);
  }
  u32(v: number): this {
    return this.u8(v >>> 24)
      .u8(v >>> 16)
      .u8(v >>> 8)
      .u8(v);
  }
  u48(v: number): this {
    return this.u16(0)
      .u16(Math.floor(v / 2 ** 32))
      .u32(v % 2 ** 32);
  }
  bytes(b: Uint8Array): this {
    for (const x of b) this.parts.push(x);
    return this;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

class Reader {
  private pos = 0;
  constructor(private readonly bytes: Uint8Array) {}
  get done(): boolean {
    return this.pos === this.bytes.length;
  }
  u8(): number {
    if (this.pos + 1 > this.bytes.length) fail("bad-message");
    return this.bytes[this.pos++]!;
  }
  u16(): number {
    return (this.u8() << 8) | this.u8();
  }
  u32(): number {
    return ((this.u8() << 24) | (this.u8() << 16) | (this.u8() << 8) | this.u8()) >>> 0;
  }
  /** A 64-bit size; values above 2^48 are rejected as a bad offer. */
  size(): number {
    const high = this.u16();
    const mid = this.u16();
    const low = this.u32();
    if (high !== 0) fail("bad-offer");
    return mid * 2 ** 32 + low;
  }
  take(n: number): Uint8Array {
    if (this.pos + n > this.bytes.length) fail("bad-message");
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  rest(): Uint8Array {
    const out = this.bytes.subarray(this.pos);
    this.pos = this.bytes.length;
    return out;
  }
}

function writeRanges(w: Writer, ranges: readonly ChunkRange[]): void {
  checkRanges(ranges);
  w.u16(ranges.length);
  for (const r of ranges) w.u32(r.start).u32(r.end);
}

function checkRanges(ranges: readonly ChunkRange[]): void {
  if (ranges.length > RANGES_MAX) fail("bad-ranges");
  let prevEnd = -1;
  for (const r of ranges) {
    const ok =
      Number.isInteger(r.start) &&
      Number.isInteger(r.end) &&
      r.start >= 0 &&
      r.end > r.start &&
      r.end <= 2 ** 32 &&
      r.start > prevEnd;
    if (!ok) fail("bad-ranges");
    prevEnd = r.end;
  }
}

function readRanges(r: Reader): ChunkRange[] {
  const count = r.u16();
  if (count > RANGES_MAX) fail("bad-ranges");
  const out: ChunkRange[] = [];
  for (let i = 0; i < count; i++) {
    const start = r.u32();
    const end = r.u32();
    out.push({ start, end });
  }
  checkRanges(out);
  return out;
}

/** UTF-8 bytes of a string; lone surrogates become U+FFFD. */
function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (const ch of text) {
    let cp = ch.codePointAt(0)!;
    if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 63),
        0x80 | ((cp >> 6) & 63),
        0x80 | (cp & 63),
      );
  }
  return Uint8Array.from(out);
}

/** Strict UTF-8: null for overlong forms, surrogates, values above U+10FFFF and truncated sequences. */
function utf8Decode(bytes: Uint8Array): string | null {
  let s = "";
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i]!;
    let n = 0;
    let cp = 0;
    let min = 0;
    if (b < 0x80) cp = b;
    else if (b >= 0xc2 && b <= 0xdf) [n, cp, min] = [1, b & 0x1f, 0x80];
    else if (b >= 0xe0 && b <= 0xef) [n, cp, min] = [2, b & 0x0f, 0x800];
    else if (b >= 0xf0 && b <= 0xf4) [n, cp, min] = [3, b & 0x07, 0x10000];
    else return null;
    for (let k = 1; k <= n; k++) {
      const c = bytes[i + k];
      if (c === undefined || (c & 0xc0) !== 0x80) return null;
      cp = (cp << 6) | (c & 0x3f);
    }
    if (n > 0 && (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))) return null;
    s += String.fromCodePoint(cp);
    i += n + 1;
  }
  return s;
}

function checkTid(tid: Uint8Array): void {
  if (tid.length !== TRANSFER_ID_LEN) fail("bad-message");
}

export function encodeTransferMessage(m: TransferMessage): Uint8Array {
  const w = new Writer();
  checkTid(m.tid);
  switch (m.t) {
    case "offer": {
      if (!validGeometry(m.size, m.chunkSize) || m.sha256.length !== 32) fail("bad-offer");
      const name = utf8Encode(m.name);
      if (name.length > NAME_MAX || m.name.includes("\u0000")) fail("bad-name");
      w.u8(T_OFFER).bytes(m.tid).u48(m.size).u32(m.chunkSize).bytes(m.sha256);
      w.u16(name.length).bytes(name);
      break;
    }
    case "accept":
      w.u8(T_ACCEPT).bytes(m.tid);
      writeRanges(w, m.have);
      break;
    case "chunk":
      if (!Number.isInteger(m.index) || m.index < 0 || m.index > CHUNKS_MAX - 1)
        fail("bad-message");
      if (m.data.length < 1 || m.data.length > CHUNK_DATA_MAX) fail("bad-message");
      w.u8(T_CHUNK).bytes(m.tid).u32(m.index).bytes(m.data);
      break;
    case "have":
      w.u8(T_HAVE).bytes(m.tid);
      writeRanges(w, m.have);
      break;
    case "done":
      if (m.status !== DONE_VERIFIED && m.status !== DONE_HASH_MISMATCH) fail("bad-message");
      w.u8(T_DONE).bytes(m.tid).u8(m.status);
      break;
    case "cancel":
      if (!(m.reason >= CANCEL_DECLINED && m.reason <= CANCEL_FAILED)) fail("bad-message");
      w.u8(T_CANCEL).bytes(m.tid).u8(m.reason);
      break;
  }
  const out = w.done();
  if (out.length > MESSAGE_MAX) fail("too-large");
  return out;
}

export function decodeTransferMessage(bytes: Uint8Array): TransferMessage {
  if (bytes.length > MESSAGE_MAX) fail("too-large");
  const r = new Reader(bytes);
  const type = r.u8();
  if (type < T_OFFER || type > T_CANCEL) fail("unknown-type");
  const tid = r.take(TRANSFER_ID_LEN).slice();
  let m: TransferMessage;
  switch (type) {
    case T_OFFER: {
      const size = r.size();
      const chunkSize = r.u32();
      const sha256 = r.take(32).slice();
      const nameLen = r.u16();
      if (nameLen > NAME_MAX) fail("bad-name");
      const raw = r.take(nameLen);
      const name = utf8Decode(raw) ?? fail("bad-name");
      if (name.includes("\u0000")) fail("bad-name");
      if (!validGeometry(size, chunkSize)) fail("bad-offer");
      m = { t: "offer", tid, size, chunkSize, sha256, name };
      break;
    }
    case T_ACCEPT:
      m = { t: "accept", tid, have: readRanges(r) };
      break;
    case T_CHUNK: {
      const index = r.u32();
      const data = r.rest().slice();
      if (index === CHUNKS_MAX || data.length < 1) fail("bad-message");
      m = { t: "chunk", tid, index, data };
      break;
    }
    case T_HAVE:
      m = { t: "have", tid, have: readRanges(r) };
      break;
    case T_DONE:
      m = { t: "done", tid, status: r.u8() };
      if (m.status > DONE_HASH_MISMATCH) fail("bad-message");
      break;
    default:
      m = { t: "cancel", tid, reason: r.u8() };
      if (m.reason > CANCEL_FAILED) fail("bad-message");
  }
  if (!r.done) fail("bad-message");
  return m;
}
