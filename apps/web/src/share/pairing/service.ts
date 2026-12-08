// The pairing flows (docs/CRYPTO.md section 4 and 8): show a code, enter a code, show a QR invite, scan one, and the
// offline key-card exchange. Each flow creates this device's identity on first use (never earlier), runs the handshake
// from `engine.ts` over a `PairingTransport`, and stores the pair record; nothing else writes one.
import { RelayRequestError } from "@postapad/protocol";
import { toHex } from "@postapad/core/share/qr";
import {
  DeviceConflictError,
  type DevicesStore,
  type PairRecord,
  type PairVia,
} from "../devices-store";
import type { IdentityStore } from "../identity";
import type { DeviceCrypto } from "../crypto/loader";
import {
  decodeInvite,
  encodeInvite,
  encodeKeyCard,
  formatCode,
  INVITE_SECRET_BYTES,
  parseCode,
  randomDigits,
  type KeyCard,
} from "./codes";
import { defaultDeviceName } from "./default-name";
import {
  PairingError,
  runPairing,
  type PairingChannel,
  type PairingErrorCode,
  type PairingLocal,
  type PairingPeer,
} from "./engine";
import type { PairingTransport } from "./relay-channel";

export interface PairingDeps {
  identity: IdentityStore;
  devices: DevicesStore;
  crypto: () => Promise<DeviceCrypto>;
  /** A relay connection for pairing (already limited to allowed addresses by the caller). */
  connect: (relayUrl: string) => PairingTransport | Promise<PairingTransport>;
  now?: () => number;
  random?: (bytes: number) => Uint8Array;
}

/** What the device showing a code or a QR invite displays once the relay reserved it. */
export type Shown = { kind: "code"; code: string } | { kind: "invite"; invite: string };

export interface PairingAttempt {
  /** Resolves with what to display; the joining side (enter code, scan invite) resolves with null. */
  shown: Promise<Shown | null>;
  /** The stored pair record, or a PairingError. */
  done: Promise<PairRecord>;
  /** Ends the attempt; `done` rejects with `cancelled`. */
  cancel(): void;
}

function mapRelayError(e: unknown): PairingError {
  if (e instanceof PairingError) return e;
  if (e instanceof RelayRequestError) {
    if (e.code === "unknown-room" || e.code === "nameplate-expired")
      return new PairingError("unknown-code");
    if (e.code === "timeout" || e.code === "disconnected" || e.code === "closed")
      return new PairingError("unreachable");
    if (e.code === "auth-required" || e.code === "auth-failed")
      return new PairingError("needs-token");
    // The relay is full or this device used up its share: nothing is wrong with the code, try again later.
    if (e.code === "rate-limited" || e.code === "quota-exceeded" || e.code === "room-full")
      return new PairingError("relay-busy");
    return new PairingError("refused");
  }
  return new PairingError("protocol");
}

async function localDevice(deps: PairingDeps): Promise<PairingLocal> {
  const keys = await deps.identity.ensure();
  const name = (await deps.devices.ownName()) ?? defaultDeviceName();
  return {
    deviceId: keys.deviceId,
    name,
    noisePrivate: keys.noisePrivate,
    noisePublic: keys.noisePublic,
    agePublic: keys.agePublic,
  };
}

async function store(deps: PairingDeps, peer: PairingPeer, via: PairVia): Promise<PairRecord> {
  const record: PairRecord = {
    deviceId: peer.deviceId,
    name: peer.name,
    noisePublic: peer.noisePublic,
    agePublic: peer.agePublic,
    pairedAt: (deps.now ?? Date.now)(),
    via,
    lastSeen: null,
  };
  try {
    await deps.devices.save(record);
  } catch (e) {
    if (e instanceof DeviceConflictError)
      throw new PairingError("device-conflict", { existing: e.existing, incoming: e.incoming });
    throw e;
  }
  return record;
}

/** The user chose to replace the paired device that clashed with a new pairing (never done on its own). */
export async function replacePairedDevice(
  deps: PairingDeps,
  conflict: { incoming: PairRecord },
): Promise<PairRecord> {
  await deps.devices.replace(conflict.incoming);
  return conflict.incoming;
}

interface Plan {
  via: PairVia;
  relay: string;
  initiator: boolean;
  /** Joins (or reserves) the room and works out the PAKE password. */
  open(
    transport: PairingTransport,
    crypto: DeviceCrypto,
  ): Promise<{
    channel: PairingChannel;
    password: Uint8Array;
    shown: Shown | null;
    timeoutMs?: number;
    finish?: () => Promise<void>;
  }>;
}

function attempt(deps: PairingDeps, plan: Plan): PairingAttempt {
  const abort = new AbortController();
  let transport: PairingTransport | null = null;
  let resolveShown!: (s: Shown | null) => void;
  let rejectShown!: (e: unknown) => void;
  const shown = new Promise<Shown | null>((res, rej) => {
    resolveShown = res;
    rejectShown = rej;
  });
  shown.catch(() => undefined); // `done` carries the same failure
  let finish: (() => Promise<void>) | undefined;

  const done = (async (): Promise<PairRecord> => {
    try {
      const [crypto, local] = await Promise.all([deps.crypto(), localDevice(deps)]);
      if (abort.signal.aborted) throw new PairingError("cancelled");
      transport = await deps.connect(plan.relay);
      const opened = await plan.open(transport, crypto);
      finish = opened.finish;
      resolveShown(opened.shown);
      const peer = await runPairing({
        initiator: plan.initiator,
        password: opened.password,
        crypto,
        local,
        channel: opened.channel,
        signal: abort.signal,
        ...(opened.timeoutMs !== undefined ? { timeoutMs: opened.timeoutMs } : {}),
      });
      const record = await store(deps, peer, plan.via);
      await finish?.().catch(() => undefined);
      return record;
    } catch (e) {
      const err = mapRelayError(e);
      rejectShown(err);
      await finish?.().catch(() => undefined);
      throw err;
    } finally {
      transport?.close();
    }
  })();
  done.catch(() => undefined);
  return { shown, done, cancel: () => abort.abort() };
}

/** Shows a short code (`12-345 678`) on this device; the other device types it. */
export function showCode(deps: PairingDeps, relay: string): PairingAttempt {
  return attempt(deps, {
    via: "code",
    relay,
    initiator: false,
    async open(transport, crypto) {
      const host = await transport.host();
      const digits = randomDigits(6, deps.random);
      return {
        channel: host.channel,
        password: crypto.codePassword(host.nameplate, digits),
        shown: { kind: "code", code: formatCode(host.nameplate, digits) },
        timeoutMs: host.ttlSec * 1000,
        finish: () => host.closeNameplate(),
      };
    },
  });
}

/** Types a code shown on the other device. Returns null when the text is not a code. */
export function enterCode(deps: PairingDeps, relay: string, text: string): PairingAttempt | null {
  const code = parseCode(text);
  if (!code) return null;
  return attempt(deps, {
    via: "code",
    relay,
    initiator: true,
    async open(transport, crypto) {
      const channel = await transport.join(code.nameplate);
      return {
        channel,
        password: crypto.codePassword(code.nameplate, code.digits),
        shown: null,
      };
    },
  });
}

/** Shows a QR invite: the other device scans it, with no code to type. */
export function showInvite(deps: PairingDeps, relay: string): PairingAttempt {
  return attempt(deps, {
    via: "qr-invite",
    relay,
    initiator: false,
    async open(transport, crypto) {
      const host = await transport.host();
      const secret = (deps.random ?? ((n) => randomBytes(n)))(INVITE_SECRET_BYTES);
      return {
        channel: host.channel,
        password: crypto.invitePassword(host.nameplate, secret),
        shown: {
          kind: "invite",
          invite: encodeInvite({ relay, nameplate: host.nameplate, secret }),
        },
        timeoutMs: host.ttlSec * 1000,
        finish: () => host.closeNameplate(),
      };
    },
  });
}

/** Scans an invite shown on the other device. Returns null when the text is not an invite. */
export function scanInvite(deps: PairingDeps, text: string): PairingAttempt | null {
  const invite = decodeInvite(text);
  if (!invite) return null;
  return attempt(deps, {
    via: "qr-invite",
    relay: invite.relay,
    initiator: true,
    async open(transport, crypto) {
      const channel = await transport.join(invite.nameplate);
      return {
        channel,
        password: crypto.invitePassword(invite.nameplate, invite.secret),
        shown: null,
      };
    },
  });
}

function randomBytes(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

/** This device's key card as the QR text to show for the other device (creates the identity on first use). */
export async function ownKeyCardText(deps: PairingDeps): Promise<string> {
  const local = await localDevice(deps);
  return encodeKeyCard({
    deviceId: local.deviceId,
    name: local.name,
    noisePublic: local.noisePublic,
    agePublic: local.agePublic,
  });
}

/** Stores the device of a scanned key card (offline pairing; the person compared fingerprints if they wished). */
export async function acceptKeyCard(deps: PairingDeps, card: KeyCard): Promise<PairRecord> {
  const own = await deps.identity.ensure();
  if (card.deviceId === own.deviceId || toHex(card.noisePublic) === toHex(own.noisePublic))
    throw new PairingError("protocol");
  return store(deps, card, "qr-mutual");
}

export type { PairingErrorCode };
