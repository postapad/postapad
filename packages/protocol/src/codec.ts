// Control-frame codec: size check, JSON parse, field validation, canonical encoding. Mirrors
// crates/postapad-protocol/src/codec.rs; the golden frames in fixtures/protocol/ pin both.
//
// Each message is rebuilt field by field in the canonical order (the Rust declaration order), so
// `encode` gives the same bytes as the Rust side, unknown fields are dropped and `null` optionals
// become absent. Errors never quote the frame: it may hold tokens.

import {
  FORWARD_PAYLOAD_MAX,
  ICE_FIELD_MAX,
  ICE_SERVERS_MAX,
  ICE_URLS_MAX,
  MAX_TEXT_FRAME,
  SIGNAL_BODY_MAX,
} from "./gen/constants";
import type {
  ClientMessage,
  ErrorCode,
  IceServer,
  Limits,
  PeerState,
  RelayMessage,
  Welcome,
} from "./gen/types";
import {
  TOO_LARGE,
  checkAuthToken,
  checkBody,
  checkClientName,
  checkMsgId,
  checkNameplate,
  checkResumeToken,
  checkRoomId,
  checkSessionId,
  type Invalid,
} from "./ids";

/** Every error code, in the Rust declaration order. */
export const ERROR_CODES = [
  "bad-version",
  "auth-required",
  "auth-failed",
  "rate-limited",
  "too-large",
  "room-full",
  "unknown-room",
  "unknown-peer",
  "nameplate-expired",
  "forward-disabled",
  "quota-exceeded",
  "bad-message",
  "internal",
] as const satisfies readonly ErrorCode[];

/** After one of these the relay closes the connection; reconnecting with the same settings is pointless. */
export const FATAL_ERROR_CODES = [
  "bad-version",
  "auth-required",
  "auth-failed",
] as const satisfies readonly ErrorCode[];

export const PEER_STATES = [
  "joined",
  "away",
  "resumed",
  "left",
] as const satisfies readonly PeerState[];

export const CLIENT_TAGS = [
  "hello",
  "allocate",
  "join",
  "signal",
  "close-nameplate",
  "leave",
  "ping",
] as const satisfies readonly ClientMessage["t"][];

export const RELAY_TAGS = [
  "welcome",
  "allocated",
  "joined",
  "ack",
  "signal",
  "pong",
  "peer",
  "error",
] as const satisfies readonly RelayMessage["t"][];

export function isFatal(code: ErrorCode): boolean {
  return (FATAL_ERROR_CODES as readonly ErrorCode[]).includes(code);
}

/** A rejected frame: `code` is `bad-message` or `too-large`; `reason` is a fixed text. */
export class ProtocolError extends Error {
  constructor(
    readonly code: "bad-message" | "too-large",
    readonly reason: string,
  ) {
    super(`${code}: ${reason}`);
    this.name = "ProtocolError";
  }
}

type Obj = Record<string, unknown>;

function fail(reason: Invalid): never {
  throw new ProtocolError(reason.startsWith(TOO_LARGE) ? "too-large" : "bad-message", reason);
}

function obj(v: unknown): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    fail("frame does not match the message schema");
  }
  return v as Obj;
}

function has(o: Obj, key: string): boolean {
  return Object.hasOwn(o, key) && o[key] !== null && o[key] !== undefined;
}

function str(o: Obj, key: string, check?: (s: string) => Invalid | null): string {
  const v = o[key];
  if (typeof v !== "string") fail("frame does not match the message schema");
  const why = check?.(v);
  if (why) fail(why);
  return v;
}

function u32(o: Obj, key: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 0xffffffff) {
    fail("frame does not match the message schema");
  }
  return v;
}

function bool(o: Obj, key: string): boolean {
  const v = o[key];
  if (typeof v !== "boolean") fail("frame does not match the message schema");
  return v;
}

function arr(o: Obj, key: string): unknown[] {
  const v = o[key];
  if (!Array.isArray(v)) fail("frame does not match the message schema");
  return v;
}

function oneOf<T extends string>(o: Obj, key: string, values: readonly T[]): T {
  const v = str(o, key);
  if (!(values as readonly string[]).includes(v)) fail("frame does not match the message schema");
  return v as T;
}

function clientMessage(o: Obj): ClientMessage {
  const t = str(o, "t");
  switch (t) {
    case "hello": {
      const v = u32(o, "v");
      if (v === 0) fail("protocol version 0");
      const client = str(o, "client", checkClientName);
      if (!has(o, "auth")) return { t, v, client };
      const token = str(obj(o.auth), "token", checkAuthToken);
      return { t, v, client, auth: { token } };
    }
    case "allocate":
    case "ping":
      return { t, id: str(o, "id", checkMsgId) };
    case "join": {
      const id = str(o, "id", checkMsgId);
      const room = str(o, "room", checkRoomId);
      if (!has(o, "resume")) return { t, id, room };
      return { t, id, room, resume: str(o, "resume", checkResumeToken) };
    }
    case "signal": {
      const id = str(o, "id", checkMsgId);
      const room = str(o, "room", checkRoomId);
      const to = has(o, "to") ? u32(o, "to") : undefined;
      const body = str(o, "body", checkBody);
      return to === undefined ? { t, id, room, body } : { t, id, room, to, body };
    }
    case "close-nameplate":
    case "leave":
      return { t, id: str(o, "id", checkMsgId), room: str(o, "room", checkRoomId) };
    default:
      return fail("frame does not match the message schema");
  }
}

function limits(o: Obj): Limits {
  return {
    signalBody: u32(o, "signalBody"),
    forwardPayload: u32(o, "forwardPayload"),
    roomCapacity: u32(o, "roomCapacity"),
    msgRate: u32(o, "msgRate"),
    msgBurst: u32(o, "msgBurst"),
    idleSec: u32(o, "idleSec"),
    resumeSec: u32(o, "resumeSec"),
  };
}

function iceServer(o: Obj): IceServer {
  const urls = arr(o, "urls");
  if (urls.length === 0 || urls.length > ICE_URLS_MAX) fail("ICE server needs 1-4 URLs");
  const checked = urls.map((u) => {
    if (typeof u !== "string") return fail("frame does not match the message schema");
    const schemeOk = ["stun:", "stuns:", "turn:", "turns:"].some((p) => u.startsWith(p));
    if (!schemeOk || utf8Length(u) > ICE_FIELD_MAX) {
      fail("ICE URL is not stun:, stuns:, turn: or turns:");
    }
    return u;
  });
  const out: IceServer = { urls: checked };
  for (const key of ["username", "credential"] as const) {
    if (has(o, key)) {
      const v = str(o, key);
      if (utf8Length(v) > ICE_FIELD_MAX) fail("ICE credential is too long");
      out[key] = v;
    }
  }
  return out;
}

function welcome(o: Obj): Welcome {
  const w: Welcome = {
    v: u32(o, "v"),
    session: str(o, "session", checkSessionId),
    peerId: u32(o, "peerId"),
    limits: limits(obj(o.limits)),
    ice: arr(o, "ice").map((s) => iceServer(obj(s))),
    forward: bool(o, "forward"),
    minClientV: u32(o, "minClientV"),
  };
  if (w.v === 0 || w.minClientV === 0 || w.minClientV > w.v) {
    fail("welcome versions are inconsistent");
  }
  const l = w.limits;
  if (
    l.signalBody === 0 ||
    l.signalBody > SIGNAL_BODY_MAX ||
    l.forwardPayload > FORWARD_PAYLOAD_MAX
  ) {
    fail("welcome limits exceed the protocol maximum");
  }
  if (w.forward !== l.forwardPayload > 0) {
    fail("welcome forward flag and forward limit disagree");
  }
  if (l.roomCapacity < 2 || l.msgRate === 0 || l.msgBurst === 0 || l.idleSec === 0) {
    fail("welcome limits are zero");
  }
  if (w.ice.length > ICE_SERVERS_MAX) fail("too many ICE servers");
  return w;
}

function relayMessage(o: Obj): RelayMessage {
  const t = str(o, "t");
  switch (t) {
    case "welcome":
      return { t, ...welcome(o) };
    case "allocated":
      return {
        t,
        re: str(o, "re", checkMsgId),
        nameplate: str(o, "nameplate", checkNameplate),
        ttlSec: u32(o, "ttlSec"),
      };
    case "joined":
      return {
        t,
        re: str(o, "re", checkMsgId),
        room: str(o, "room", checkRoomId),
        peer: u32(o, "peer"),
        peers: arr(o, "peers").map((_, i) => u32(o.peers as Obj, String(i))),
        resume: str(o, "resume", checkResumeToken),
      };
    case "ack":
    case "pong":
      return { t, re: str(o, "re", checkMsgId) };
    case "signal":
      return {
        t,
        id: str(o, "id", checkMsgId),
        room: str(o, "room", checkRoomId),
        from: u32(o, "from"),
        body: str(o, "body", checkBody),
      };
    case "peer":
      return {
        t,
        room: str(o, "room", checkRoomId),
        peer: u32(o, "peer"),
        state: oneOf(o, "state", PEER_STATES),
      };
    case "error": {
      const re = has(o, "re") ? str(o, "re", checkMsgId) : undefined;
      const code = oneOf(o, "code", ERROR_CODES);
      const retryAfterMs = has(o, "retryAfterMs") ? u32(o, "retryAfterMs") : undefined;
      return {
        t,
        ...(re === undefined ? {} : { re }),
        code,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      };
    }
    default:
      return fail("frame does not match the message schema");
  }
}

/** UTF-8 length of a string without TextEncoder (lone surrogates count as U+FFFD, 3 bytes). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

function parse(text: string): Obj {
  if (utf8Length(text) > MAX_TEXT_FRAME) fail(`${TOO_LARGE}: frame is over the size limit`);
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    fail("frame is not JSON");
  }
  return obj(v);
}

/** Parses and validates a client frame. Throws `ProtocolError`. */
export function decodeClientMessage(text: string): ClientMessage {
  return clientMessage(parse(text));
}

/** Parses and validates a relay frame. Throws `ProtocolError`. */
export function decodeRelayMessage(text: string): RelayMessage {
  return relayMessage(parse(text));
}

/** Validates and encodes a client message canonically. Throws `ProtocolError`. */
export function encodeClientMessage(msg: ClientMessage): string {
  return JSON.stringify(clientMessage(msg));
}

/** Validates and encodes a relay message canonically. Throws `ProtocolError`. */
export function encodeRelayMessage(msg: RelayMessage): string {
  return JSON.stringify(relayMessage(msg));
}
