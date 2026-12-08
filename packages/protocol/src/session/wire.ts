// Session wire format: the L1 envelope on a link and the L2 frames inside encrypted L1 frames.
// Contract: docs/SESSION.md. Fixtures: fixtures/session/wire.json (run by every implementation).

import { SIGNAL_BODY_MAX } from "../gen/constants";

/** Version of the L2 frames, carried in `hello`. */
export const SESSION_WIRE_V = 1;

/** Every link carries frames up to this many bytes (the relay's signal body limit). */
export const LINK_FRAME_MAX = SIGNAL_BODY_MAX;
/** Bytes an encrypted frame adds to its plaintext (8-byte counter + 16-byte tag; docs/CRYPTO.md). */
export const CRYPTO_FRAME_OVERHEAD = 24;
/** L1 envelope type bytes. */
export const ENVELOPE_HANDSHAKE = 0x01;
export const ENVELOPE_FRAME = 0x02;
/** Largest L2 frame: one envelope byte and the crypto overhead must still fit a link frame. */
export const SESSION_FRAME_MAX = LINK_FRAME_MAX - 1 - CRYPTO_FRAME_OVERHEAD;
export const CHANNEL_NAME_MAX = 32;
export const MESSAGE_ID_MAX = 64;
/** Largest `data` header: type, channel (length + 32), seq, id (length + 64). */
export const DATA_HEADER_MAX = 1 + 1 + CHANNEL_NAME_MAX + 4 + 1 + MESSAGE_ID_MAX;
/** Largest channel message. */
export const MESSAGE_MAX = SESSION_FRAME_MAX - DATA_HEADER_MAX;
/** Session ids are 16 random bytes per side. */
export const SESSION_ID_LEN = 16;
/** Sequence numbers above `next` that one acknowledgement can mark as received (64-bit map). */
export const ACK_MAP_BITS = 64;
/** Highest sequence number a sender uses (so `next` always fits 32 bits). */
export const SEQ_MAX = 0xfffffffe;

export const CHANNEL_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const MESSAGE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/** Close codes carried by `close`. */
export const CLOSE_NORMAL = 0;
export const CLOSE_BAD_VERSION = 1;
export const CLOSE_RESTARTED = 2;

const T_HELLO = 0x01;
const T_DATA = 0x02;
const T_ACK = 0x03;
const T_CLOSE = 0x04;
const T_PING = 0x05;
const T_PONG = 0x06;

/** Receive state of one channel: every seq below `next` was delivered; `have` lists buffered seqs above it. */
export interface AckEntry {
  channel: string;
  next: number;
  /** Ascending, each in `next + 1 ..= next + 64`. */
  have: number[];
}

export type SessionFrame =
  | { t: "hello"; v: number; seen: boolean; sid: Uint8Array; acks: AckEntry[] }
  /** `id` "" means the automatic id `#<seq>`. */
  | { t: "data"; channel: string; seq: number; id: string; payload: Uint8Array }
  | { t: "ack"; acks: AckEntry[] }
  | { t: "close"; code: number }
  | { t: "ping" }
  | { t: "pong" };

export type WireErrorCode =
  "bad-frame" | "unknown-type" | "bad-channel" | "bad-id" | "bad-ack" | "too-large";

/** A frame that cannot be decoded or encoded. The message is the code; it never contains frame content. */
export class SessionWireError extends Error {
  constructor(readonly code: WireErrorCode) {
    super(code);
    this.name = "SessionWireError";
  }
}

const fail = (code: WireErrorCode): never => {
  throw new SessionWireError(code);
};

function isAscii(bytes: Uint8Array, re: RegExp): string | null {
  let s = "";
  for (const b of bytes) {
    if (b > 0x7e) return null;
    s += String.fromCharCode(b);
  }
  return re.test(s) ? s : null;
}

class Reader {
  private pos = 0;
  constructor(private readonly bytes: Uint8Array) {}
  get done(): boolean {
    return this.pos === this.bytes.length;
  }
  u8(): number {
    if (this.pos + 1 > this.bytes.length) fail("bad-frame");
    return this.bytes[this.pos++]!;
  }
  u32(): number {
    const b = this.take(4);
    return ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0;
  }
  take(n: number): Uint8Array {
    if (this.pos + n > this.bytes.length) fail("bad-frame");
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  rest(): Uint8Array {
    const out = this.bytes.subarray(this.pos);
    this.pos = this.bytes.length;
    return out;
  }
  channel(): string {
    const len = this.u8();
    if (len === 0 || len > CHANNEL_NAME_MAX) fail("bad-channel");
    return isAscii(this.take(len), CHANNEL_NAME_RE) ?? fail("bad-channel");
  }
  acks(min: number): AckEntry[] {
    const count = this.u8();
    if (count < min) fail("bad-ack");
    const out: AckEntry[] = [];
    for (let i = 0; i < count; i++) {
      const channel = this.channel();
      const next = this.u32();
      const hi = this.u32();
      const lo = this.u32();
      if (out.some((e) => e.channel === channel)) fail("bad-ack");
      const have: number[] = [];
      for (let bit = 0; bit < ACK_MAP_BITS; bit++) {
        const set = bit < 32 ? (lo >>> bit) & 1 : (hi >>> (bit - 32)) & 1;
        if (set === 0) continue;
        const seq = next + 1 + bit;
        if (seq > 0xffffffff) fail("bad-ack");
        have.push(seq);
      }
      out.push({ channel, next, have });
    }
    return out;
  }
}

/** Decodes one L2 frame (the plaintext of one L1 frame). Throws `SessionWireError`. */
export function decodeSessionFrame(bytes: Uint8Array): SessionFrame {
  if (bytes.length > SESSION_FRAME_MAX) fail("too-large");
  const r = new Reader(bytes);
  const type = r.u8();
  let frame: SessionFrame;
  switch (type) {
    case T_HELLO: {
      const v = r.u8();
      const flags = r.u8();
      if ((flags & ~1) !== 0) fail("bad-frame");
      const sid = r.take(SESSION_ID_LEN).slice();
      frame = { t: "hello", v, seen: (flags & 1) === 1, sid, acks: r.acks(0) };
      break;
    }
    case T_DATA: {
      const channel = r.channel();
      const seq = r.u32();
      const idLen = r.u8();
      if (idLen > MESSAGE_ID_MAX) fail("bad-id");
      const id = idLen === 0 ? "" : (isAscii(r.take(idLen), MESSAGE_ID_RE) ?? fail("bad-id"));
      return { t: "data", channel, seq, id, payload: r.rest().slice() };
    }
    case T_ACK:
      frame = { t: "ack", acks: r.acks(1) };
      break;
    case T_CLOSE:
      frame = { t: "close", code: r.u8() };
      break;
    case T_PING:
      frame = { t: "ping" };
      break;
    case T_PONG:
      frame = { t: "pong" };
      break;
    default:
      return fail("unknown-type");
  }
  if (!r.done) fail("bad-frame");
  return frame;
}

class Writer {
  private readonly parts: number[] = [];
  private payload: Uint8Array | null = null;
  u8(n: number): this {
    this.parts.push(n & 0xff);
    return this;
  }
  u32(n: number): this {
    return this.u8(n >>> 24)
      .u8(n >>> 16)
      .u8(n >>> 8)
      .u8(n);
  }
  bytes(b: Uint8Array): this {
    for (const x of b) this.parts.push(x);
    return this;
  }
  ascii(s: string): this {
    for (let i = 0; i < s.length; i++) this.parts.push(s.charCodeAt(i));
    return this;
  }
  channel(name: string): this {
    if (!CHANNEL_NAME_RE.test(name)) fail("bad-channel");
    return this.u8(name.length).ascii(name);
  }
  acks(entries: AckEntry[], min: number): this {
    if (entries.length < min || entries.length > 255) fail("bad-ack");
    this.u8(entries.length);
    const seen = new Set<string>();
    for (const e of entries) {
      if (seen.has(e.channel)) fail("bad-ack");
      seen.add(e.channel);
      if (!isU32(e.next)) fail("bad-ack");
      let hi = 0;
      let lo = 0;
      let last = e.next;
      for (const seq of e.have) {
        const bit = seq - e.next - 1;
        if (!isU32(seq) || seq <= last || bit >= ACK_MAP_BITS) fail("bad-ack");
        last = seq;
        if (bit < 32) lo = (lo | (1 << bit)) >>> 0;
        else hi = (hi | (1 << (bit - 32))) >>> 0;
      }
      this.channel(e.channel).u32(e.next).u32(hi).u32(lo);
    }
    return this;
  }
  tail(payload: Uint8Array): this {
    this.payload = payload;
    return this;
  }
  finish(): Uint8Array {
    const len = this.parts.length + (this.payload?.length ?? 0);
    if (len > SESSION_FRAME_MAX) fail("too-large");
    const out = new Uint8Array(len);
    out.set(this.parts);
    if (this.payload) out.set(this.payload, this.parts.length);
    return out;
  }
}

const isU32 = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;

/** Encodes one L2 frame canonically. Throws `SessionWireError` for a value the format cannot carry. */
export function encodeSessionFrame(frame: SessionFrame): Uint8Array {
  const w = new Writer();
  switch (frame.t) {
    case "hello":
      if (!isU8(frame.v) || frame.sid.length !== SESSION_ID_LEN) fail("bad-frame");
      return w
        .u8(T_HELLO)
        .u8(frame.v)
        .u8(frame.seen ? 1 : 0)
        .bytes(frame.sid)
        .acks(frame.acks, 0)
        .finish();
    case "data":
      if (!isU32(frame.seq)) fail("bad-frame");
      if (frame.id !== "" && !MESSAGE_ID_RE.test(frame.id)) fail("bad-id");
      return w
        .u8(T_DATA)
        .channel(frame.channel)
        .u32(frame.seq)
        .u8(frame.id.length)
        .ascii(frame.id)
        .tail(frame.payload)
        .finish();
    case "ack":
      return w.u8(T_ACK).acks(frame.acks, 1).finish();
    case "close":
      if (!isU8(frame.code)) fail("bad-frame");
      return w.u8(T_CLOSE).u8(frame.code).finish();
    case "ping":
      return w.u8(T_PING).finish();
    case "pong":
      return w.u8(T_PONG).finish();
  }
}

const isU8 = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 0xff;

/** L1 envelope of handshake message number `step` (0-based, counting both directions). */
export function envelopeHandshake(step: number, message: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + message.length);
  out[0] = ENVELOPE_HANDSHAKE;
  out[1] = step;
  out.set(message, 2);
  return out;
}

/** L1 envelope of an encrypted frame. */
export function envelopeFrame(frame: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + frame.length);
  out[0] = ENVELOPE_FRAME;
  out.set(frame, 1);
  return out;
}

export type Envelope =
  { kind: "handshake"; step: number; message: Uint8Array } | { kind: "frame"; frame: Uint8Array };

/** Splits an L1 envelope; null for anything else (ignored by receivers). */
export function openEnvelope(bytes: Uint8Array): Envelope | null {
  if (bytes.length > LINK_FRAME_MAX) return null;
  if (bytes[0] === ENVELOPE_HANDSHAKE && bytes.length >= 2) {
    return { kind: "handshake", step: bytes[1]!, message: bytes.subarray(2) };
  }
  if (bytes[0] === ENVELOPE_FRAME && bytes.length >= 2) {
    return { kind: "frame", frame: bytes.subarray(1) };
  }
  return null;
}
