// Validators for the scalar wire types and the message id generator. Same rules as the Rust crate
// (crates/postapad-protocol/src/ids.rs); the golden frames in fixtures/protocol/ pin both.

import { decodeBase64, decodeBase64Url, encodeBase64Url } from "./base64";
import { AUTH_TOKEN_MAX, CLIENT_NAME_MAX, SIGNAL_BODY_MAX } from "./gen/constants";
import type { MsgId, RoomId } from "./gen/types";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export const MSG_ID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const NAMEPLATE_RE = /^[1-9][0-9]{0,3}$/;

/** Why a value was rejected; never contains the value. */
export type Invalid = string;

export function checkMsgId(s: string): Invalid | null {
  return MSG_ID_RE.test(s) ? null : "message id is not a canonical ULID";
}

export function checkResumeToken(s: string): Invalid | null {
  return decodeBase64Url(s)?.length === 16
    ? null
    : "resume token is not 16 bytes of canonical base64url";
}

export function checkSessionId(s: string): Invalid | null {
  return SESSION_ID_RE.test(s) ? null : "session id is not 1-64 base64url characters";
}

export function checkNameplate(s: string): Invalid | null {
  return NAMEPLATE_RE.test(s) ? null : "nameplate is not a number 1-9999";
}

export function checkRoomId(s: string): Invalid | null {
  if (s.startsWith("nameplate:")) return checkNameplate(s.slice("nameplate:".length));
  if (s.startsWith("pair:")) {
    return decodeBase64Url(s.slice("pair:".length))?.length === 32
      ? null
      : "pair room is not 32 bytes of canonical base64url";
  }
  return "room id has an unknown kind";
}

function asciiRange(s: string, lo: number, hi: number, max: number): boolean {
  if (s.length === 0 || s.length > max) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < lo || c > hi) return false;
  }
  return true;
}

export function checkClientName(s: string): Invalid | null {
  return asciiRange(s, 0x20, 0x7e, CLIENT_NAME_MAX)
    ? null
    : "client name is not 1-64 printable ASCII characters";
}

export function checkAuthToken(s: string): Invalid | null {
  return asciiRange(s, 0x21, 0x7e, AUTH_TOKEN_MAX)
    ? null
    : "auth token is not 1-256 visible ASCII characters";
}

/** Marker for values that are well-formed but over a size limit (mapped to `too-large`). */
export const TOO_LARGE = "too-large";

export function checkBody(s: string): Invalid | null {
  if (s.length > Math.ceil(SIGNAL_BODY_MAX / 3) * 4) return `${TOO_LARGE}: body`;
  const bytes = decodeBase64(s);
  if (bytes === null) return "body is not canonical base64";
  if (bytes.length === 0) return "body is empty";
  if (bytes.length > SIGNAL_BODY_MAX) return `${TOO_LARGE}: body`;
  return null;
}

/** The room of a nameplate. */
export function nameplateRoom(nameplate: string): RoomId {
  return `nameplate:${nameplate}`;
}

/** The `pair:` room for a 32-byte room key (derived by the clients; the relay never sees the key). */
export function pairRoom(key: Uint8Array): RoomId {
  if (key.length !== 32) throw new RangeError("pair room key must be 32 bytes");
  return `pair:${encodeBase64Url(key)}`;
}

/**
 * Canonical ULID from a millisecond time (0..2^48-1) and 10 random bytes. Pure; see `newMsgId` for
 * the default sources.
 */
export function msgIdFrom(ms: number, random: Uint8Array): MsgId {
  if (!Number.isInteger(ms) || ms < 0 || ms > 0xffffffffffff) {
    throw new RangeError("time out of range");
  }
  if (random.length !== 10) throw new RangeError("random part must be 10 bytes");
  let value = BigInt(ms) << 80n;
  for (let i = 0; i < 10; i++) value |= BigInt(random[i]!) << BigInt(8 * (9 - i));
  let out = "";
  for (let i = 25; i >= 0; i--) out += CROCKFORD[Number((value >> BigInt(i * 5)) & 31n)]!;
  return out;
}

interface WebCryptoLike {
  getRandomValues(array: Uint8Array): Uint8Array;
  subtle: { digest(algorithm: "SHA-256", data: Uint8Array): Promise<ArrayBuffer> };
}

/** Web Crypto (browsers, workers and Node all expose it as `globalThis.crypto`). */
export function webCrypto(): WebCryptoLike {
  const c = (globalThis as unknown as { crypto?: WebCryptoLike }).crypto;
  if (!c) throw new Error("Web Crypto is not available");
  return c;
}

/** A fresh message id from the clock and Web Crypto randomness. */
export function newMsgId(now: number = Date.now()): MsgId {
  return msgIdFrom(now, webCrypto().getRandomValues(new Uint8Array(10)));
}
