// L0 link over one direct WebSocket to a Postapad server (`GET /v1/ws`, docs/SERVER.md section 2). The first
// WebSocket message is the text opening that says who is connecting; every message after it is one binary
// secure-link envelope (docs/SESSION.md section 2.1). The WebSocket itself is injected (`apps/web/src/net/` adapts the
// real one), so this module stays free of DOM and Node APIs.
import { webCrypto } from "../ids";
import { LINK_FRAME_MAX } from "../session/wire";
import type { Link, Off } from "../transport";

/** The part of a WebSocket the link uses. The adapter sets `binaryType` to `arraybuffer`. */
export interface WsDirectSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** Who opens the link: a paired member with its Noise public key, or a device that holds an invite code. */
export type WsDirectOpening =
  { readonly kind: "member"; readonly publicKey: Uint8Array } | { readonly kind: "invite" };

/** WebSocket close codes of `/v1/ws` (docs/SERVER.md section 2.5). */
export const WS_DIRECT_CLOSE = {
  normal: 1000,
  badOpening: 4400,
  unknownDevice: 4401,
  removed: 4403,
  secureLink: 4408,
  replaced: 4409,
  limited: 4429,
} as const;

/** Version of the opening message and of the server API this client speaks. */
export const WS_DIRECT_OPENING_V = 1;
export const SERVER_API_V = 1;
/** The opening must reach the server within 10 s of the upgrade; a socket that has not opened by then is given up. */
export const WS_DIRECT_CONNECT_TIMEOUT_MS = 10_000;

const HEX = "0123456789abcdef";

export function keyToHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += HEX[b >> 4]! + HEX[b & 15]!;
  return s;
}

/** 32-byte key from 64 lower- or upper-case hex digits, or null. */
export function keyFromHex(text: unknown): Uint8Array | null {
  if (typeof text !== "string" || !/^[0-9a-fA-F]{64}$/.test(text)) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** The text of the opening message (section 2.1). */
export function encodeWsDirectOpening(opening: WsDirectOpening): string {
  if (opening.kind === "invite") return JSON.stringify({ t: "hello", v: 1, invite: true });
  if (opening.publicKey.length !== 32) throw new RangeError("a Noise public key has 32 bytes");
  return JSON.stringify({ t: "hello", v: 1, key: keyToHex(opening.publicKey) });
}

/**
 * The pre-shared key of an invite link: `SHA-256("postapad-server-invite-v1" || server public key)`, so the `XXpsk3`
 * handshake succeeds only against the server whose key the device expects (section 2.3). The invite code is never
 * part of it.
 */
export async function serverInvitePsk(serverPublic: Uint8Array): Promise<Uint8Array> {
  if (serverPublic.length !== 32) throw new RangeError("a Noise public key has 32 bytes");
  const label = "postapad-server-invite-v1";
  const input = new Uint8Array(label.length + 32);
  for (let i = 0; i < label.length; i++) input[i] = label.charCodeAt(i);
  input.set(serverPublic, label.length);
  return new Uint8Array(await webCrypto().subtle.digest("SHA-256", input));
}

/** `GET /v1/info` (section 1). */
export interface ServerInfo {
  readonly serverApi: number;
  readonly protocolV: number;
  readonly publicKey: Uint8Array;
  readonly fingerprint: string;
}

/** Checks the JSON of `/v1/info`; null when it is not a server answer this client understands. */
export function parseServerInfo(value: unknown): ServerInfo | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const publicKey = keyFromHex(v.publicKey);
  if (
    !Number.isSafeInteger(v.serverApi) ||
    !Number.isSafeInteger(v.protocolV) ||
    publicKey === null ||
    typeof v.fingerprint !== "string" ||
    v.fingerprint.length === 0 ||
    v.fingerprint.length > 64
  ) {
    return null;
  }
  return {
    serverApi: v.serverApi as number,
    protocolV: v.protocolV as number,
    publicKey,
    fingerprint: v.fingerprint,
  };
}

/** Fingerprints compare by their digits only (spaces, dashes and grouping are ignored). */
export function sameFingerprint(a: string, b: string): boolean {
  const digits = (s: string) => s.replace(/[^0-9]/g, "");
  const x = digits(a);
  return x.length > 0 && x === digits(b);
}

/** A direct link; `closeCode` is the WebSocket close code once it closed (null while open or for a local close). */
export interface WsDirectLink extends Link {
  readonly closeCode: number | null;
}

export type WsDirectConnectError = "timeout" | "refused";

export class WsDirectConnectFailed extends Error {
  constructor(
    readonly kind: WsDirectConnectError,
    /** The WebSocket close code, when the server answered with one. */
    readonly code: number | null,
    readonly reason: string,
  ) {
    super(`ws-direct: ${kind}${code === null ? "" : ` ${code}`}${reason ? ` ${reason}` : ""}`);
    this.name = "WsDirectConnectFailed";
  }
}

export interface WsDirectConnectOptions {
  /** Makes the WebSocket (the adapter checks the URL; it never carries a secret). */
  createSocket: () => WsDirectSocket;
  opening: WsDirectOpening;
  /** Times out a socket that never opens; injected so tests stay deterministic. */
  setTimer: (fn: () => void, ms: number) => () => void;
  timeoutMs?: number;
}

function bytesOf(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return null;
}

/**
 * Opens the WebSocket, sends the opening and resolves with the link once the socket is open. Rejects with
 * `WsDirectConnectFailed` when the socket closes or times out first (an HTTP refusal such as `429` arrives as a close
 * without a code the server chose).
 */
export function connectWsDirect(o: WsDirectConnectOptions): Promise<WsDirectLink> {
  const opening = encodeWsDirectOpening(o.opening);
  return new Promise<WsDirectLink>((resolve, reject) => {
    let socket: WsDirectSocket;
    try {
      socket = o.createSocket();
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const bytesListeners = new Set<(b: Uint8Array) => void>();
    const closeListeners = new Set<(r: string) => void>();
    let opened = false;
    let closed = false;
    let closeCode: number | null = null;

    const finish = (reason: string): void => {
      if (closed) return;
      closed = true;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      for (const l of [...closeListeners]) l(reason);
    };

    const cancelTimer = o.setTimer(() => {
      if (opened || closed) return;
      closed = true;
      try {
        socket.close();
      } catch {
        // already closing
      }
      reject(new WsDirectConnectFailed("timeout", null, ""));
    }, o.timeoutMs ?? WS_DIRECT_CONNECT_TIMEOUT_MS);

    const link: WsDirectLink = {
      kind: "ws-direct",
      get closeCode() {
        return closeCode;
      },
      send(bytes) {
        if (bytes.length > LINK_FRAME_MAX) throw new RangeError("link frame over 16384 bytes");
        if (closed || bytes.length === 0) return;
        try {
          socket.send(bytes);
        } catch {
          // A socket that is closing drops the frame; the session resends on the next link.
        }
      },
      onBytes(l): Off {
        bytesListeners.add(l);
        return () => bytesListeners.delete(l);
      },
      onClose(l): Off {
        closeListeners.add(l);
        return () => closeListeners.delete(l);
      },
      close() {
        if (closed) return;
        try {
          socket.close(WS_DIRECT_CLOSE.normal);
        } catch {
          // already closing
        }
        finish("closed");
      },
    };

    socket.onopen = () => {
      if (closed) return;
      opened = true;
      cancelTimer();
      try {
        socket.send(opening);
      } catch {
        finish("send-failed");
        reject(new WsDirectConnectFailed("refused", null, ""));
        return;
      }
      resolve(link);
    };
    socket.onmessage = (e) => {
      if (closed) return;
      const bytes = bytesOf(e.data);
      // The server sends binary envelopes only; anything else is ignored, like any undecodable frame.
      if (!bytes || bytes.length === 0 || bytes.length > LINK_FRAME_MAX) return;
      const copy = bytes.slice();
      for (const l of [...bytesListeners]) l(copy);
    };
    socket.onerror = () => {
      // The close event follows and carries what is known.
    };
    socket.onclose = (e) => {
      if (closed) return;
      cancelTimer();
      closeCode = e.code;
      const reason = e.reason.length > 0 && e.reason.length <= 64 ? e.reason : String(e.code);
      if (!opened) {
        closed = true;
        reject(new WsDirectConnectFailed("refused", e.code, e.reason.slice(0, 64)));
        return;
      }
      finish(reason);
    };
  });
}
