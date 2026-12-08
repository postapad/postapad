// Ciphertext forwarder frames (WebSocket binary frames), used only when `welcome.forward` is true.
// Mirrors crates/postapad-protocol/src/forward.rs.
//
//   offset 0   1 byte    type = 0x01
//   offset 1   16 bytes  room hash = SHA-256(UTF-8 room id)[0..16]
//   offset 17  4 bytes   peer id, big-endian: recipient (client to relay) or sender (relay to client)
//   offset 21  1..=65536 payload, opaque (already encrypted end to end by the peers)

import { FORWARD_FRAME_TYPE, FORWARD_HEADER_LEN, FORWARD_PAYLOAD_MAX } from "./gen/constants";
import type { PeerId, RoomId } from "./gen/types";
import { webCrypto } from "./ids";

export interface ForwardFrame {
  roomHash: Uint8Array;
  peer: PeerId;
  payload: Uint8Array;
}

export type ForwardErrorKind = "truncated" | "unknown-type" | "too-large";

export class ForwardError extends Error {
  constructor(readonly kind: ForwardErrorKind) {
    super(`forward frame: ${kind}`);
    this.name = "ForwardError";
  }
}

function utf8(s: string): Uint8Array {
  const out: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else {
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
  }
  return new Uint8Array(out);
}

/** First 16 bytes of SHA-256 over the room id. */
export async function roomHash(room: RoomId): Promise<Uint8Array> {
  const digest = await webCrypto().subtle.digest("SHA-256", utf8(room));
  return new Uint8Array(digest).slice(0, 16);
}

export function encodeForwardFrame(frame: ForwardFrame): Uint8Array {
  if (frame.roomHash.length !== 16) throw new RangeError("room hash must be 16 bytes");
  if (!Number.isInteger(frame.peer) || frame.peer < 0 || frame.peer > 0xffffffff) {
    throw new RangeError("peer id out of range");
  }
  if (frame.payload.length === 0) throw new ForwardError("truncated");
  if (frame.payload.length > FORWARD_PAYLOAD_MAX) throw new ForwardError("too-large");
  const out = new Uint8Array(FORWARD_HEADER_LEN + frame.payload.length);
  out[0] = FORWARD_FRAME_TYPE;
  out.set(frame.roomHash, 1);
  new DataView(out.buffer).setUint32(17, frame.peer, false);
  out.set(frame.payload, FORWARD_HEADER_LEN);
  return out;
}

/** Parses a binary frame; the payload is a view into `bytes`. Throws `ForwardError`. */
export function decodeForwardFrame(bytes: Uint8Array): ForwardFrame {
  if (bytes.length <= FORWARD_HEADER_LEN) throw new ForwardError("truncated");
  if (bytes[0] !== FORWARD_FRAME_TYPE) throw new ForwardError("unknown-type");
  const payload = bytes.subarray(FORWARD_HEADER_LEN);
  if (payload.length > FORWARD_PAYLOAD_MAX) throw new ForwardError("too-large");
  const peer = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(17, false);
  return { roomHash: bytes.slice(1, 17), peer, payload };
}
