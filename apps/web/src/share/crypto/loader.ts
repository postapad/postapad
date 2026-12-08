// The device crypto (pairing key exchange, handshakes, frames, derivations; docs/CRYPTO.md) is the WebAssembly build
// of the Rust crypto crate. It loads lazily: nothing is fetched or compiled until a sharing feature asks for it, then
// once per page. Compiling WebAssembly needs 'wasm-unsafe-eval' in script-src (csp.ts).
//
// App code reaches the build only through `DeviceCrypto`, which leaves out the build's test-only entry points
// (deterministic PAKE and fixed handshake keys); a lint rule bans those names elsewhere too.
import type * as Glue from "@postapad/crypto-wasm";
import type { Handshake, Pake } from "@postapad/crypto-wasm";

export type { Handshake, Pake, SecureChannel } from "@postapad/crypto-wasm";

/** What the app may call. Every failure throws an `Error` whose message is a stable code (docs/CRYPTO.md §2). */
export interface DeviceCrypto {
  /** A new X25519 private key (32 bytes). */
  generatePrivateKey(): Uint8Array;
  /** The X25519 public key of a private key. */
  publicKey(privateKey: Uint8Array): Uint8Array;
  /** Fingerprint of a Noise public key: six groups of five digits. */
  fingerprint(publicKey: Uint8Array): string;
  /** Pair key of this device (private key) and a paired device (its Noise public key). */
  pairKey(localPrivate: Uint8Array, remotePublic: Uint8Array): Uint8Array;
  /** Relay room of two paired devices on a UTC day `YYYY-MM-DD`. */
  pairRoom(pairKey: Uint8Array, utcDay: string): string;
  /** PAKE password of a short code `N-DDDDDD`. */
  codePassword(nameplate: string, digits: string): Uint8Array;
  /** PAKE password of a QR invite (16-byte secret). */
  invitePassword(nameplate: string, secret: Uint8Array): Uint8Array;
  /** Noise pre-shared key from the PAKE key. */
  pakePsk(pakeKey: Uint8Array): Uint8Array;
  /** Starts a PAKE run with fresh randomness. */
  startPake(password: Uint8Array): Pake;
  /** Pairing handshake (`XXpsk3`). */
  pairingHandshake(initiator: boolean, localPrivate: Uint8Array, psk: Uint8Array): Handshake;
  /** Session handshake between paired devices (`KK`). */
  sessionHandshake(
    initiator: boolean,
    localPrivate: Uint8Array,
    remotePublic: Uint8Array,
  ): Handshake;
  /** Version of the end-to-end session. */
  sessionVersion(): number;
  /** Bytes a frame adds to its plaintext. */
  frameOverhead(): number;
  /** Largest plaintext one frame carries. */
  maxPlaintextLen(): number;
}

/** The app's view of an initialised build (tests pass a build they initialised from the file). */
export function deviceCryptoFrom(glue: typeof Glue): DeviceCrypto {
  return {
    generatePrivateKey: () => glue.generatePrivateKey(),
    publicKey: (k) => glue.publicKey(k),
    fingerprint: (k) => glue.fingerprint(k),
    pairKey: (local, remote) => glue.pairKey(local, remote),
    pairRoom: (key, day) => glue.pairRoom(key, day),
    codePassword: (nameplate, digits) => glue.codePassword(nameplate, digits),
    invitePassword: (nameplate, secret) => glue.invitePassword(nameplate, secret),
    pakePsk: (key) => glue.pakePsk(key),
    startPake: (password) => glue.Pake.start(password),
    pairingHandshake: (initiator, local, psk) => glue.Handshake.pairing(initiator, local, psk),
    sessionHandshake: (initiator, local, remote) =>
      glue.Handshake.session(initiator, local, remote),
    sessionVersion: () => glue.sessionVersion(),
    frameOverhead: () => glue.frameOverhead(),
    maxPlaintextLen: () => glue.maxPlaintextLen(),
  };
}

let loading: Promise<DeviceCrypto> | null = null;

/**
 * The device crypto, loaded on first call and shared by every later one. A failed load (offline before the file was
 * cached, a policy that refuses WebAssembly) rejects this call and lets the next call try again.
 */
export function loadDeviceCrypto(): Promise<DeviceCrypto> {
  loading ??= import("./wasm-entry")
    .then((m) => m.initGlue())
    .then(deviceCryptoFrom)
    .catch((e: unknown) => {
      loading = null;
      throw e;
    });
  return loading;
}
