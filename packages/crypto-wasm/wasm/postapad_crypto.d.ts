/* tslint:disable */
/* eslint-disable */

/**
 * One side of a Noise handshake.
 */
export class Handshake {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Turns the finished handshake into a frame channel; this object is used up.
     *
     * # Errors
     * `bad-state`.
     */
    intoSecure(): SecureChannel;
    /**
     * Pairing handshake with a fixed ephemeral key, for test vectors only.
     *
     * # Errors
     * `bad-input`.
     */
    static pairingWithEphemeralForTests(initiator: boolean, local_private: Uint8Array | number[], psk: Uint8Array | number[], ephemeral: Uint8Array | number[]): Handshake;
    /**
     * Pairing handshake (`XXpsk3`).
     *
     * # Errors
     * `bad-input`.
     */
    static pairing(initiator: boolean, local_private: Uint8Array | number[], psk: Uint8Array | number[]): Handshake;
    /**
     * Reads the peer's next handshake message.
     *
     * # Errors
     * `bad-state`, `handshake-failed`, `weak-key`.
     */
    readMessage(message: Uint8Array | number[]): void;
    /**
     * Session handshake with a fixed ephemeral key, for test vectors only.
     *
     * # Errors
     * `bad-input`, `weak-key`.
     */
    static sessionWithEphemeralForTests(initiator: boolean, local_private: Uint8Array | number[], remote_public: Uint8Array | number[], ephemeral: Uint8Array | number[]): Handshake;
    /**
     * Session handshake (`KK`).
     *
     * # Errors
     * `bad-input`, `weak-key`.
     */
    static session(initiator: boolean, local_private: Uint8Array | number[], remote_public: Uint8Array | number[]): Handshake;
    /**
     * Writes our next handshake message.
     *
     * # Errors
     * `bad-state`, `handshake-failed`.
     */
    writeMessage(): Uint8Array;
    /**
     * The handshake hash so far.
     */
    readonly handshakeHash: Uint8Array | undefined;
    /**
     * Whether the handshake is complete.
     */
    readonly isFinished: boolean;
    /**
     * Whether we write the next message.
     */
    readonly isMyTurn: boolean;
    /**
     * The peer's static public key once known (authenticated only when finished).
     */
    readonly remoteStatic: Uint8Array | undefined;
}

/**
 * One side of a SPAKE2 run.
 */
export class Pake {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Finishes with the peer's message; returns the 32-byte key. Usable once.
     *
     * # Errors
     * `pake-failed`, `bad-state`.
     */
    finish(inbound: Uint8Array | number[]): Uint8Array;
    /**
     * Deterministic start for test vectors only.
     *
     * # Errors
     * `bad-input`.
     */
    static startWithSeedForTests(password: Uint8Array | number[], seed: Uint8Array | number[]): Pake;
    /**
     * Starts a run with fresh randomness.
     *
     * # Errors
     * `bad-input`, `random`.
     */
    static start(password: Uint8Array | number[]): Pake;
    /**
     * The message to send to the peer.
     *
     * # Errors
     * `bad-state` after `finish`.
     */
    readonly message: Uint8Array;
}

/**
 * Encrypted frames after a handshake.
 */
export class SecureChannel {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Decrypts one frame from the peer.
     *
     * # Errors
     * `bad-frame`, `too-large`, `stale`, `replay`, `decrypt`.
     */
    open(frame: Uint8Array | number[]): Uint8Array;
    /**
     * Encrypts one frame.
     *
     * # Errors
     * `too-large`, `exhausted`.
     */
    seal(plaintext: Uint8Array | number[]): Uint8Array;
    /**
     * The final handshake hash.
     */
    readonly handshakeHash: Uint8Array;
    /**
     * Whether this side started the handshake.
     */
    readonly isInitiator: boolean;
    /**
     * The peer's static public key.
     */
    readonly remoteStatic: Uint8Array;
}

/**
 * SPAKE2 password of a short code.
 *
 * # Errors
 * `bad-input`.
 */
export function codePassword(nameplate: string, digits: string): Uint8Array;

/**
 * Fingerprint of a public key (six groups of five digits).
 *
 * # Errors
 * `bad-input`.
 */
export function fingerprint(public_key: Uint8Array | number[]): string;

/**
 * Bytes a frame adds to its plaintext.
 */
export function frameOverhead(): number;

/**
 * A new X25519 private key (32 bytes).
 *
 * # Errors
 * `random`.
 */
export function generatePrivateKey(): Uint8Array;

/**
 * SPAKE2 password of a QR invite (16-byte secret).
 *
 * # Errors
 * `bad-input`.
 */
export function invitePassword(nameplate: string, secret: Uint8Array | number[]): Uint8Array;

/**
 * Largest plaintext one frame carries.
 */
export function maxPlaintextLen(): number;

/**
 * Pair key of this device and a paired device.
 *
 * # Errors
 * `bad-input`, `weak-key`.
 */
export function pairKey(local_private: Uint8Array | number[], remote_public: Uint8Array | number[]): Uint8Array;

/**
 * Relay room (`pair:…`) of two paired devices on a UTC day `YYYY-MM-DD`.
 *
 * # Errors
 * `bad-input`.
 */
export function pairRoom(pair_key: Uint8Array | number[], utc_day: string): string;

/**
 * Noise pre-shared key from the SPAKE2 key.
 *
 * # Errors
 * `bad-input`.
 */
export function pakePsk(pake_key: Uint8Array | number[]): Uint8Array;

/**
 * The X25519 public key of a private key.
 *
 * # Errors
 * `bad-input`.
 */
export function publicKey(private_key: Uint8Array | number[]): Uint8Array;

/**
 * Version of the end-to-end session, bound into every handshake.
 */
export function sessionVersion(): number;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_handshake_free: (a: number, b: number) => void;
    readonly __wbg_pake_free: (a: number, b: number) => void;
    readonly __wbg_securechannel_free: (a: number, b: number) => void;
    readonly codePassword: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly fingerprint: (a: number, b: number, c: number) => void;
    readonly frameOverhead: () => number;
    readonly generatePrivateKey: (a: number) => void;
    readonly handshake_handshakeHash: (a: number, b: number) => void;
    readonly handshake_intoSecure: (a: number, b: number) => void;
    readonly handshake_isFinished: (a: number) => number;
    readonly handshake_isMyTurn: (a: number) => number;
    readonly handshake_pairing: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly handshake_pairingWithEphemeralForTests: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly handshake_readMessage: (a: number, b: number, c: number, d: number) => void;
    readonly handshake_remoteStatic: (a: number, b: number) => void;
    readonly handshake_session: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly handshake_sessionWithEphemeralForTests: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly handshake_writeMessage: (a: number, b: number) => void;
    readonly invitePassword: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly maxPlaintextLen: () => number;
    readonly pairKey: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly pairRoom: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly pakePsk: (a: number, b: number, c: number) => void;
    readonly pake_finish: (a: number, b: number, c: number, d: number) => void;
    readonly pake_message: (a: number, b: number) => void;
    readonly pake_start: (a: number, b: number, c: number) => void;
    readonly pake_startWithSeedForTests: (a: number, b: number, c: number, d: number, e: number) => void;
    readonly publicKey: (a: number, b: number, c: number) => void;
    readonly securechannel_handshakeHash: (a: number, b: number) => void;
    readonly securechannel_isInitiator: (a: number) => number;
    readonly securechannel_open: (a: number, b: number, c: number, d: number) => void;
    readonly securechannel_remoteStatic: (a: number, b: number) => void;
    readonly securechannel_seal: (a: number, b: number, c: number, d: number) => void;
    readonly sessionVersion: () => number;
    readonly __wbindgen_export: (a: number) => void;
    readonly __wbindgen_export2: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
    readonly __wbindgen_export3: (a: number, b: number) => number;
    readonly __wbindgen_export4: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_export5: (a: number, b: number, c: number) => void;
    readonly __wbindgen_export6: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
