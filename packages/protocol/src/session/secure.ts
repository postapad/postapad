// L1: one Noise handshake and the encrypted frames after it, over one L0 link. The handshake and the
// AEAD come from the crypto WebAssembly build (packages/crypto-wasm), injected so this package stays
// free of platform code. Contract: docs/SESSION.md (L1) and docs/CRYPTO.md.

import type { Link, Off, SecureSession } from "../transport";
import { SESSION_FRAME_MAX, envelopeFrame, envelopeHandshake, openEnvelope } from "./wire";

/** One side of a Noise handshake; the crypto build's `Handshake` has this shape. */
export interface NoiseHandshake {
  readonly isFinished: boolean;
  readonly isMyTurn: boolean;
  readonly remoteStatic: Uint8Array | undefined;
  writeMessage(): Uint8Array;
  readMessage(message: Uint8Array): void;
  /** Uses up the handshake. */
  intoSecure(): NoiseChannel;
  free(): void;
}

/** Encrypted frames after a handshake; the crypto build's `SecureChannel` has this shape. */
export interface NoiseChannel {
  readonly remoteStatic: Uint8Array;
  seal(plaintext: Uint8Array): Uint8Array;
  open(frame: Uint8Array): Uint8Array;
  free(): void;
}

/** The parts of the crypto build a session uses; pass the module itself. */
export interface SessionCrypto {
  Handshake: {
    session(initiator: boolean, localPrivate: Uint8Array, remotePublic: Uint8Array): NoiseHandshake;
    pairing(initiator: boolean, localPrivate: Uint8Array, psk: Uint8Array): NoiseHandshake;
  };
  fingerprint(publicKey: Uint8Array): string;
  sessionVersion(): number;
}

/** Timers, injected so tests are deterministic. Timers only time out and resend; they never order work. */
export interface SessionClock {
  now(): number;
  /** Schedules `fn`; returns a function that cancels it. */
  setTimer(fn: () => void, ms: number): () => void;
}

/** While waiting for the peer, the last handshake message is sent again this often. */
export const HANDSHAKE_RESEND_MS = 1000;
/** A handshake that is not finished by then fails. */
export const HANDSHAKE_TIMEOUT_MS = 15000;
/** Frames that arrive before our side finished the handshake are kept (up to this many) and opened after. */
export const EARLY_FRAMES_MAX = 16;

export type SecureState = "handshaking" | "open" | "closed";

export interface SecureLinkOptions {
  clock: SessionClock;
  fingerprint: (publicKey: Uint8Array) => string;
  protocolV: number;
  resendMs?: number;
  timeoutMs?: number;
}

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Reports an error thrown by app code without disturbing the protocol state. */
export function reportListenerError(e: unknown): void {
  void Promise.reject(e instanceof Error ? e : new Error(String(e)));
}

function emit<A extends unknown[]>(listeners: Set<(...args: A) => void>, ...args: A): void {
  for (const l of [...listeners]) {
    try {
      l(...args);
    } catch (e) {
      reportListenerError(e);
    }
  }
}

/**
 * An authenticated, encrypted pipe over one link. Handshake messages are resent while waiting and
 * answered again when the peer repeats one, so a lossy link still completes; frames are opened in any
 * order, at most once (the crypto build's replay window). It owns the link: closing one closes the other.
 */
export class SecureLink implements SecureSession {
  readonly protocolV: number;
  private st: SecureState = "handshaking";
  private hs: NoiseHandshake | null;
  private ch: NoiseChannel | null = null;
  /** Every handshake message so far, both directions, by step. */
  private readonly steps: { mine: boolean; message: Uint8Array }[] = [];
  private early: Uint8Array[] = [];
  private remote: Uint8Array | null = null;
  private fp = "";
  private readonly offs: Off[] = [];
  private cancelResend: (() => void) | null = null;
  private cancelTimeout: (() => void) | null = null;
  private readonly openListeners = new Set<() => void>();
  private readonly messageListeners = new Set<(plaintext: Uint8Array) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  /** Frames dropped because they did not open (replayed, stale, damaged, wrong key). */
  dropped = 0;

  constructor(
    readonly link: Link,
    handshake: NoiseHandshake,
    private readonly options: SecureLinkOptions,
  ) {
    this.hs = handshake;
    this.protocolV = options.protocolV;
  }

  get state(): SecureState {
    return this.st;
  }

  /** The peer's static key once open. */
  get remoteStatic(): Uint8Array | null {
    return this.remote;
  }

  /** Fingerprint of the peer's static key once open, else "". */
  get remoteFingerprint(): string {
    return this.fp;
  }

  /** Subscribes to the link and sends the first handshake message when it is ours. */
  start(): void {
    if (this.st !== "handshaking" || this.offs.length > 0) return;
    this.offs.push(
      this.link.onBytes((b) => {
        this.onBytes(b);
      }),
      this.link.onClose((reason) => {
        this.shut(`link-closed: ${reason}`, false);
      }),
    );
    this.cancelTimeout = this.options.clock.setTimer(() => {
      this.cancelTimeout = null;
      if (this.st === "handshaking") this.close("handshake-timeout");
    }, this.options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS);
    this.scheduleResend();
    this.advance();
  }

  onOpen(listener: () => void): Off {
    this.openListeners.add(listener);
    return () => this.openListeners.delete(listener);
  }

  onMessage(listener: (plaintext: Uint8Array) => void): Off {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onClose(listener: (reason: string) => void): Off {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  /** Encrypts and sends one message (at most `SESSION_FRAME_MAX` bytes). Throws unless open. */
  send(plaintext: Uint8Array): void {
    if (this.st !== "open" || !this.ch) throw new Error("not-open");
    if (plaintext.length > SESSION_FRAME_MAX) throw new Error("too-large");
    let frame: Uint8Array;
    try {
      frame = this.ch.seal(plaintext);
    } catch (e) {
      const code = e instanceof Error ? e.message : "seal";
      this.close(code);
      throw e;
    }
    this.link.send(envelopeFrame(frame));
  }

  close(reason = "closed"): void {
    this.shut(reason, true);
  }

  private shut(reason: string, closeLink: boolean): void {
    if (this.st === "closed") return;
    this.st = "closed";
    this.cancelResend?.();
    this.cancelTimeout?.();
    this.cancelResend = null;
    this.cancelTimeout = null;
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.hs?.free();
    this.ch?.free();
    this.hs = null;
    this.ch = null;
    this.early = [];
    if (closeLink) this.link.close();
    emit(this.closeListeners, reason);
  }

  private isClosed(): boolean {
    return this.st === "closed";
  }

  private scheduleResend(): void {
    this.cancelResend = this.options.clock.setTimer(() => {
      this.cancelResend = null;
      if (this.st !== "handshaking") return;
      const last = this.steps.length - 1;
      if (last >= 0 && this.steps[last]!.mine) this.sendStep(last);
      this.scheduleResend();
    }, this.options.resendMs ?? HANDSHAKE_RESEND_MS);
  }

  private sendStep(step: number): void {
    this.link.send(envelopeHandshake(step, this.steps[step]!.message));
  }

  private onBytes(bytes: Uint8Array): void {
    if (this.st === "closed") return;
    const env = openEnvelope(bytes);
    if (!env) return;
    if (env.kind === "frame") {
      if (this.ch) this.openFrame(env.frame);
      else if (this.early.length < EARLY_FRAMES_MAX) this.early.push(env.frame.slice());
      return;
    }
    const { step, message } = env;
    const known = this.steps[step];
    if (known) {
      // A repeat: the peer missed our answer. Answer again, but only to the exact same message.
      const answer = this.steps[step + 1];
      if (!known.mine && answer?.mine && bytesEqual(known.message, message))
        this.sendStep(step + 1);
      return;
    }
    const hs = this.hs;
    if (!hs || step !== this.steps.length || hs.isMyTurn) return;
    try {
      hs.readMessage(message);
    } catch (e) {
      this.close(`handshake-failed: ${e instanceof Error ? e.message : "error"}`);
      return;
    }
    this.steps.push({ mine: false, message: message.slice() });
    this.advance();
  }

  private advance(): void {
    const hs = this.hs;
    if (!hs) return;
    try {
      while (!hs.isFinished && hs.isMyTurn) {
        const message = hs.writeMessage();
        this.steps.push({ mine: true, message });
        this.sendStep(this.steps.length - 1);
        if (this.st !== "handshaking") return;
      }
      if (!hs.isFinished) return;
      const ch = hs.intoSecure();
      this.hs = null;
      this.ch = ch;
      this.remote = ch.remoteStatic.slice();
      this.fp = this.options.fingerprint(this.remote);
    } catch (e) {
      this.close(`handshake-failed: ${e instanceof Error ? e.message : "error"}`);
      return;
    }
    // The side that read the last handshake message has authenticated everything. The side that wrote
    // it (for example the pairing initiator, before the pre-shared key is proven) waits for the first
    // frame that opens, and keeps resending its last message until then.
    if (!this.steps[this.steps.length - 1]!.mine) this.becomeOpen();
    const early = this.early;
    this.early = [];
    for (const f of early) {
      // A listener may have closed the link meanwhile.
      if (this.isClosed()) return;
      this.openFrame(f);
    }
  }

  private becomeOpen(): void {
    this.st = "open";
    this.cancelTimeout?.();
    this.cancelTimeout = null;
    emit(this.openListeners);
  }

  private openFrame(frame: Uint8Array): void {
    let plaintext: Uint8Array;
    try {
      plaintext = this.ch!.open(frame);
    } catch {
      this.dropped++;
      return;
    }
    if (this.st === "handshaking") this.becomeOpen();
    if (this.isClosed()) return;
    emit(this.messageListeners, plaintext);
  }
}
