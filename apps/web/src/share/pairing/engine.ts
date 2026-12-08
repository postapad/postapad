// The pairing handshake (docs/CRYPTO.md section 4) over a narrow message channel. One run is one attempt: both devices
// exchange a PAKE message (the code is the password), run the Noise XXpsk3 handshake with the PAKE key as pre-shared
// key, then swap their device id, name and file-key inside the encrypted channel. A wrong code never gets past the
// third handshake message, and a run is never reused, so a code allows one guess.
//
// The channel is the only thing this file knows about the network: the relay-backed one is in `relay-channel.ts`, tests
// use two in-memory ends. The device crypto comes in as an argument (the lazily loaded WebAssembly build).
import type { Off } from "@postapad/protocol";
import { fromHex, toHex } from "@postapad/core/share/qr";
import type { DeviceCrypto, Handshake, SecureChannel } from "../crypto/loader";
import { DEVICE_ID_PATTERN } from "../identity";
import { normalizeDeviceName, type PairRecord } from "../devices-store";

/** A pipe to the other device in this pairing attempt (messages may be lost, never altered undetected). */
export interface PairingChannel {
  send(bytes: Uint8Array): Promise<void>;
  onMessage(listener: (bytes: Uint8Array) => void): Off;
  /** Told when the other device arrives (true) or leaves for good (false). */
  onPeer(listener: (present: boolean) => void): Off;
  hasPeer(): boolean;
  /** The pipe broke and will not come back. */
  onClose(listener: (reason: string) => void): Off;
}

export type PairingErrorCode =
  /** The codes did not match (or someone in between tried a guess). */
  | "wrong-code"
  | "peer-left"
  | "timeout"
  | "cancelled"
  /** The other side sent something that does not belong in this exchange. */
  | "protocol"
  | "closed"
  /** The relay could not be reached (or went away before the pairing started). */
  | "unreachable"
  /** The relay does not know this code: typed wrong, already used, or it ran out. */
  | "unknown-code"
  /** The relay refused the request (something other than the cases below). */
  | "refused"
  /** The relay runs in token mode and wants an access token this device does not have, or it is wrong. */
  | "needs-token"
  /** The relay is full, or this device has used up its share of codes or rooms for now. */
  | "relay-busy"
  /** The relay is not turned on for this page yet (a new relay needs a reload first). */
  | "relay-not-enabled"
  /** The other device claims the id or the key of a different device that is already paired; nothing was stored. */
  | "device-conflict";

export class PairingError extends Error {
  constructor(
    readonly code: PairingErrorCode,
    /** For `device-conflict`: the paired device that was kept and the one that was refused. */
    readonly conflict?: { existing: PairRecord; incoming: PairRecord },
  ) {
    super(`pairing failed: ${code}`);
    this.name = "PairingError";
  }
}

/** This device as the engine needs it. */
export interface PairingLocal {
  deviceId: string;
  name: string;
  noisePrivate: Uint8Array;
  noisePublic: Uint8Array;
  agePublic: Uint8Array;
}

/** The other device, once the exchange is complete. `noisePublic` is authenticated by the handshake. */
export interface PairingPeer {
  deviceId: string;
  name: string;
  noisePublic: Uint8Array;
  agePublic: Uint8Array;
}

export interface PairingOptions {
  /** The device that typed or scanned the code starts the handshake. */
  initiator: boolean;
  /** PAKE password of the code (`codePassword` / `invitePassword`). */
  password: Uint8Array;
  crypto: DeviceCrypto;
  local: PairingLocal;
  channel: PairingChannel;
  /** Gives up after this long (default 2 minutes). */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export const PAIRING_TIMEOUT_MS = 120_000;

const TAG_PAKE = 1;
const TAG_HANDSHAKE = 2;
const TAG_DATA = 3;
const TAG_ABORT = 4;
/** ABORT reason: the third handshake message did not verify. */
const ABORT_WRONG_CODE = 1;

const utf8 = new TextEncoder();
const utf8d = new TextDecoder("utf-8", { fatal: true });

const tagged = (tag: number, body: Uint8Array): Uint8Array => {
  const out = new Uint8Array(body.length + 1);
  out[0] = tag;
  out.set(body, 1);
  return out;
};

function parsePeerData(plain: Uint8Array): Omit<PairingPeer, "noisePublic"> | null {
  try {
    const o: unknown = JSON.parse(utf8d.decode(plain));
    if (o === null || typeof o !== "object") return null;
    const { v, deviceId, name, agePub } = o as Record<string, unknown>;
    if (v !== 1 || typeof deviceId !== "string" || !DEVICE_ID_PATTERN.test(deviceId)) return null;
    if (typeof name !== "string" || typeof agePub !== "string" || !/^[0-9a-f]{64}$/.test(agePub))
      return null;
    const clean = normalizeDeviceName(name);
    return clean === null ? null : { deviceId, name: clean, agePublic: fromHex(agePub) };
  } catch {
    return null;
  }
}

/** Runs one pairing attempt to its end: the other device, or a PairingError. Never throws anything else. */
export function runPairing(o: PairingOptions): Promise<PairingPeer> {
  const { crypto, local, channel, initiator } = o;
  return new Promise<PairingPeer>((resolve, reject) => {
    let settled = false;
    let pake: ReturnType<DeviceCrypto["startPake"]> | null = null;
    let hs: Handshake | null = null;
    let secure: SecureChannel | null = null;
    let pakeSent = false;
    let pakeDone = false;
    let queue: Promise<void> = Promise.resolve();
    const offs: Off[] = [];

    const cleanup = (): void => {
      for (const off of offs) off();
      offs.length = 0;
      for (const x of [pake, hs, secure]) {
        try {
          x?.free();
        } catch {
          // already used up
        }
      }
      pake = hs = secure = null;
    };
    const fail = (code: PairingErrorCode, tellPeer?: number): void => {
      if (settled) return;
      settled = true;
      if (tellPeer !== undefined)
        void channel.send(tagged(TAG_ABORT, Uint8Array.of(tellPeer))).catch(() => undefined);
      cleanup();
      reject(new PairingError(code));
    };
    const send = (tag: number, body: Uint8Array): void => {
      channel.send(tagged(tag, body)).catch(() => fail("closed"));
    };
    const sendPake = (): void => {
      if (pakeSent || !pake) return;
      pakeSent = true;
      send(TAG_PAKE, pake.message);
    };

    /** Writes every handshake message that is ours to write; when the handshake is finished, sends our details. */
    const advance = (): void => {
      if (!hs) return;
      while (!hs.isFinished && hs.isMyTurn) send(TAG_HANDSHAKE, hs.writeMessage());
      if (hs.isFinished && !secure) {
        secure = hs.intoSecure();
        hs = null;
        const data = JSON.stringify({
          v: 1,
          deviceId: local.deviceId,
          name: local.name,
          agePub: toHex(local.agePublic),
        });
        send(TAG_DATA, secure.seal(utf8.encode(data)));
      }
    };

    const handle = (bytes: Uint8Array): void => {
      if (settled || bytes.length < 1) return;
      const body = bytes.subarray(1);
      switch (bytes[0]) {
        case TAG_PAKE: {
          if (pakeDone || !pake) {
            fail("protocol");
            return;
          }
          sendPake(); // the other side was first: answer so it can finish too
          const key = pake.finish(body);
          pakeDone = true;
          const psk = crypto.pakePsk(key);
          key.fill(0);
          hs = crypto.pairingHandshake(initiator, local.noisePrivate, psk);
          psk.fill(0);
          advance();
          return;
        }
        case TAG_HANDSHAKE: {
          if (!hs) {
            fail("protocol");
            return;
          }
          try {
            hs.readMessage(body);
          } catch {
            // The third message is where a wrong code shows (it carries the pre-shared key).
            fail("wrong-code", ABORT_WRONG_CODE);
            return;
          }
          advance();
          return;
        }
        case TAG_DATA: {
          if (!secure) {
            fail("protocol");
            return;
          }
          let plain: Uint8Array;
          try {
            plain = secure.open(body);
          } catch {
            fail("protocol");
            return;
          }
          const peer = parsePeerData(plain);
          const noisePublic = secure.remoteStatic;
          if (!peer || peer.deviceId === local.deviceId) {
            fail("protocol");
            return;
          }
          settled = true;
          cleanup();
          resolve({ ...peer, noisePublic });
          return;
        }
        case TAG_ABORT:
          fail(body[0] === ABORT_WRONG_CODE ? "wrong-code" : "peer-left");
          return;
        default:
          fail("protocol");
      }
    };

    try {
      pake = crypto.startPake(o.password);
    } catch {
      fail("protocol");
      return;
    }
    offs.push(
      channel.onMessage((bytes) => {
        queue = queue.then(() => {
          try {
            handle(bytes);
          } catch {
            fail("protocol");
          }
        });
      }),
      channel.onPeer((present) => {
        if (!present) fail("peer-left");
        else sendPake();
      }),
      channel.onClose(() => fail("closed")),
    );
    const timer = setTimeout(() => fail("timeout"), o.timeoutMs ?? PAIRING_TIMEOUT_MS);
    offs.push(() => clearTimeout(timer));
    if (o.signal) {
      if (o.signal.aborted) {
        fail("cancelled");
        return;
      }
      const onAbort = (): void => fail("cancelled");
      o.signal.addEventListener("abort", onAbort, { once: true });
      offs.push(() => o.signal?.removeEventListener("abort", onAbort));
    }
    if (channel.hasPeer()) sendPake();
  });
}
