// This device's sharing identity (docs/CRYPTO.md §8): a device id, a Noise key pair (pairing and sessions) and a
// separate key pair for encrypted files. Created on first use (the first pairing), never at start-up. The record lives
// only in IndexedDB `postapad-secrets`, sealed with the device's non-extractable AES-GCM key like the remembered AI
// keys; it is never written in plain form, never exported, synced, logged or put in a URL. Key generation and public
// keys come from the device crypto build; this module never does X25519 itself.
import {
  createIdbSecretBackend,
  createWrappedSecretStore,
  type WrappedSecretStore,
} from "../ai/secret-store";
import { loadDeviceCrypto, type DeviceCrypto } from "./crypto/loader";

/** Name of the sealed identity record in the device secret store. */
export const IDENTITY_SECRET_NAME = "share:identity";

const KEY_BYTES = 32;
const DEVICE_ID_BYTES = 16;
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** Device ids: 16 random bytes as 26 lower-case RFC 4648 base32 letters (no padding). */
export const DEVICE_ID_PATTERN = /^[a-z2-7]{26}$/;

/** The public part: safe to show, to send to a peer while pairing, and to log. */
export interface DeviceIdentity {
  readonly deviceId: string;
  /** X25519 public key of the Noise static key (its fingerprint is what users compare). */
  readonly noisePublic: Uint8Array;
  /** X25519 public key that paired devices encrypt files to. */
  readonly agePublic: Uint8Array;
  /** When the identity was created (ms since the epoch). */
  readonly createdAt: number;
}

/**
 * The identity with its private keys, for handshakes and file decryption. The private keys are not enumerable and
 * `JSON.stringify` writes the public part only, so logging or copying the object does not carry them along.
 */
export interface DeviceKeys extends DeviceIdentity {
  readonly noisePrivate: Uint8Array;
  readonly agePrivate: Uint8Array;
}

/** A sealed identity exists but cannot be opened (the device's wrapping key was lost, or the record is damaged). */
export class IdentityUnreadableError extends Error {
  constructor() {
    super("This device's sharing keys cannot be read.");
    this.name = "IdentityUnreadableError";
  }
}

export interface IdentityStore {
  /** The public part, or null when this device has none yet. Needs no WebAssembly. Throws IdentityUnreadableError. */
  load(): Promise<DeviceIdentity | null>;
  /** The identity with private keys, or null when there is none. Throws IdentityUnreadableError. */
  loadKeys(): Promise<DeviceKeys | null>;
  /**
   * The existing identity, or a new one. Creation is atomic across tabs: two racing calls end with the same stored
   * identity. An unreadable one is never replaced here (IdentityUnreadableError); replacing it is the user's choice
   * through `reset`.
   */
  ensure(): Promise<DeviceKeys>;
  /**
   * Deletes this device's keys; the next `ensure` makes new ones. Paired devices then no longer recognise this device,
   * so callers run it only on an explicit user action.
   */
  reset(): Promise<void>;
  /** Fingerprint of a Noise public key (this device's or a paired one's); loads the device crypto. */
  fingerprint(noisePublic: Uint8Array): Promise<string>;
}

export interface IdentityStoreDeps {
  secrets: WrappedSecretStore;
  crypto: () => Promise<DeviceCrypto>;
  now?: () => number;
  random?: (bytes: number) => Uint8Array;
}

/** The sealed JSON: version 1, keys as lower-case hex. */
interface StoredIdentity {
  v: 1;
  deviceId: string;
  noisePrivate: string;
  noisePublic: string;
  agePrivate: string;
  agePublic: string;
  createdAt: number;
}

const toHex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

function fromHex(h: unknown, bytes: number): Uint8Array | null {
  if (typeof h !== "string" || h.length !== bytes * 2 || !/^[0-9a-f]*$/.test(h)) return null;
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** RFC 4648 base32, lower case, no padding. */
export function base32(b: Uint8Array): string {
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const x of b) {
    acc = (acc << 8) | x;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32.charAt((acc >>> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32.charAt((acc << (5 - bits)) & 31);
  return out;
}

function makeKeys(
  id: DeviceIdentity,
  noisePrivate: Uint8Array,
  agePrivate: Uint8Array,
): DeviceKeys {
  const keys = {
    deviceId: id.deviceId,
    noisePublic: id.noisePublic,
    agePublic: id.agePublic,
    createdAt: id.createdAt,
  };
  Object.defineProperties(keys, {
    noisePrivate: { value: noisePrivate, enumerable: false },
    agePrivate: { value: agePrivate, enumerable: false },
    toJSON: {
      value: () => ({
        deviceId: id.deviceId,
        noisePublic: toHex(id.noisePublic),
        agePublic: toHex(id.agePublic),
        createdAt: id.createdAt,
      }),
      enumerable: false,
    },
  });
  return Object.freeze(keys) as DeviceKeys;
}

/** Parses the opened record; null for anything that is not a well-formed version 1 identity. */
function parseStored(text: string): DeviceKeys | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const r = v as Partial<Record<keyof StoredIdentity, unknown>>;
  if (r.v !== 1) return null;
  if (typeof r.deviceId !== "string" || !DEVICE_ID_PATTERN.test(r.deviceId)) return null;
  if (typeof r.createdAt !== "number" || !Number.isFinite(r.createdAt)) return null;
  const noisePrivate = fromHex(r.noisePrivate, KEY_BYTES);
  const noisePublic = fromHex(r.noisePublic, KEY_BYTES);
  const agePrivate = fromHex(r.agePrivate, KEY_BYTES);
  const agePublic = fromHex(r.agePublic, KEY_BYTES);
  if (!noisePrivate || !noisePublic || !agePrivate || !agePublic) return null;
  return makeKeys(
    { deviceId: r.deviceId, noisePublic, agePublic, createdAt: r.createdAt },
    noisePrivate,
    agePrivate,
  );
}

const publicPart = (k: DeviceKeys): DeviceIdentity =>
  Object.freeze({
    deviceId: k.deviceId,
    noisePublic: k.noisePublic,
    agePublic: k.agePublic,
    createdAt: k.createdAt,
  });

export function createIdentityStore(deps: IdentityStoreDeps): IdentityStore {
  const now = deps.now ?? (() => Date.now());
  const random = deps.random ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));

  const read = async (): Promise<DeviceKeys | null> => {
    const r = await deps.secrets.read(IDENTITY_SECRET_NAME);
    if (r.kind === "absent") return null;
    if (r.kind === "unreadable") throw new IdentityUnreadableError();
    const keys = parseStored(r.value);
    if (!keys) throw new IdentityUnreadableError();
    return keys;
  };

  return {
    async load() {
      const k = await read();
      return k ? publicPart(k) : null;
    },
    loadKeys: read,
    async ensure() {
      const existing = await read();
      if (existing) return existing;
      const c = await deps.crypto();
      const noisePrivate = c.generatePrivateKey();
      const agePrivate = c.generatePrivateKey();
      const stored: StoredIdentity = {
        v: 1,
        deviceId: base32(random(DEVICE_ID_BYTES)),
        noisePrivate: toHex(noisePrivate),
        noisePublic: toHex(c.publicKey(noisePrivate)),
        agePrivate: toHex(agePrivate),
        agePublic: toHex(c.publicKey(agePrivate)),
        createdAt: now(),
      };
      if (await deps.secrets.add(IDENTITY_SECRET_NAME, JSON.stringify(stored))) {
        const made = parseStored(JSON.stringify(stored));
        if (!made) throw new Error("The new sharing keys are malformed.");
        return made;
      }
      // Another tab stored its identity first: that one is this device's identity.
      const winner = await read();
      if (!winner) throw new Error("The sharing keys could not be stored.");
      return winner;
    },
    async reset() {
      await deps.secrets.remove(IDENTITY_SECRET_NAME);
    },
    async fingerprint(noisePublic) {
      return (await deps.crypto()).fingerprint(noisePublic);
    },
  };
}

let shared: IdentityStore | null = null;

/** The app's identity store over IndexedDB `postapad-secrets` and the lazily loaded device crypto. */
export function deviceIdentity(): IdentityStore {
  shared ??= createIdentityStore({
    secrets: createWrappedSecretStore(createIdbSecretBackend()),
    crypto: loadDeviceCrypto,
  });
  return shared;
}
