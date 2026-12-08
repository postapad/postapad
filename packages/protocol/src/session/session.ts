// L2/L3 runtime: a session between two devices that outlives its links. Each attached link gets its own
// L1 handshake; the newest one that opens carries the session and the previous one is closed. The state
// machine is SessionCore; this file only wires it to links, timers and promises. Contract: docs/SESSION.md.

import type {
  Channel,
  Link,
  LinkKind,
  Off,
  Session,
  SessionPath,
  SessionState,
} from "../transport";
import {
  type CloseReason,
  type CoreAction,
  type CoreConfig,
  type SendResult,
  SessionCore,
} from "./core";
import {
  type NoiseHandshake,
  type SecureLinkOptions,
  type SessionClock,
  type SessionCrypto,
  SecureLink,
  reportListenerError,
} from "./secure";
import { CHANNEL_NAME_RE, SESSION_ID_LEN } from "./wire";

/** Makes the handshake for a new link; `remoteStatic` is the peer key learned by an earlier link, if any. */
export type HandshakeFactory = (
  initiator: boolean,
  remoteStatic: Uint8Array | null,
) => NoiseHandshake;

/** Handshakes between paired devices (Noise KK with both keys from the pair record). */
export function pairedHandshakes(
  crypto: SessionCrypto,
  localPrivate: Uint8Array,
  remotePublic: Uint8Array,
): HandshakeFactory {
  return (initiator) => crypto.Handshake.session(initiator, localPrivate, remotePublic);
}

/** Pairing: the first link runs Noise XXpsk3 with the short-code key; later links use KK with the key it proved. */
export function pairingHandshakes(
  crypto: SessionCrypto,
  localPrivate: Uint8Array,
  psk: Uint8Array,
): HandshakeFactory {
  return (initiator, remoteStatic) =>
    remoteStatic
      ? crypto.Handshake.session(initiator, localPrivate, remoteStatic)
      : crypto.Handshake.pairing(initiator, localPrivate, psk);
}

/** The Noise initiator of two paired devices: the one with the lower public key (byte order). */
export function isInitiator(localPublic: Uint8Array, remotePublic: Uint8Array): boolean {
  for (let i = 0; i < Math.min(localPublic.length, remotePublic.length); i++) {
    if (localPublic[i] !== remotePublic[i]) return localPublic[i]! < remotePublic[i]!;
  }
  return localPublic.length < remotePublic.length;
}

export interface PeerSessionOptions {
  /** Our role in every handshake of this session; the peer takes the other one. */
  initiator: boolean;
  handshake: HandshakeFactory;
  crypto: Pick<SessionCrypto, "fingerprint" | "sessionVersion">;
  clock: SessionClock;
  /** 16 fresh random bytes. */
  sessionId: Uint8Array;
  config?: Partial<CoreConfig>;
  secure?: Pick<SecureLinkOptions, "resendMs" | "timeoutMs">;
}

/** A send that cannot complete because the session closed. */
export class SessionClosedError extends Error {
  constructor(readonly reason: CloseReason) {
    super(`session closed: ${reason}`);
    this.name = "SessionClosedError";
  }
}

const PATHS: Record<LinkKind, SessionPath> = {
  "webrtc-dc": "direct",
  "relay-forward": "relayed",
  "relay-signal": "relayed",
  memory: "direct",
  "ws-direct": "lan",
};

const hex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

interface Waiter {
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: Error) => void;
}

class SessionChannel implements Channel {
  private readonly listeners = new Set<(message: Uint8Array, id: string) => void>();
  /** Delivered while nobody listened; handed to the first listener. */
  private inbox: { message: Uint8Array; id: string }[] = [];

  constructor(
    readonly name: string,
    private readonly session: PeerSession,
  ) {}

  send(message: Uint8Array, options?: { id?: string }): Promise<void> {
    return this.session.sendOn(this.name, message, options?.id);
  }

  onMessage(listener: (message: Uint8Array, id: string) => void): Off {
    this.listeners.add(listener);
    const queued = this.inbox;
    this.inbox = [];
    for (const m of queued) this.call(listener, m.message, m.id);
    return () => this.listeners.delete(listener);
  }

  dispatch(message: Uint8Array, id: string): void {
    if (this.listeners.size === 0) {
      this.inbox.push({ message, id });
      return;
    }
    for (const l of [...this.listeners]) this.call(l, message, id);
  }

  private call(
    l: (message: Uint8Array, id: string) => void,
    message: Uint8Array,
    id: string,
  ): void {
    try {
      l(message, id);
    } catch (e) {
      reportListenerError(e);
    }
  }
}

/**
 * A session with one peer device. Attach links as they become available (relay signals first, then a
 * WebRTC data channel, ...); messages queued on channels survive link changes and are delivered once,
 * in order per channel. A restart of either side ends the session (`peer-restarted`): persistence
 * across restarts belongs to the channel's user (for example a resumable transfer).
 */
export class PeerSession implements Session {
  readonly id: string;
  private readonly core: SessionCore;
  private readonly channels = new Map<string, SessionChannel>();
  private readonly waiters = new Map<string, Waiter>();
  private readonly pendingLinks = new Set<SecureLink>();
  private current: SecureLink | null = null;
  private st: SessionState = "connecting";
  private pathNow: SessionPath = "direct";
  private remote: Uint8Array | null = null;
  private fp: string | null = null;
  private closedWith: CloseReason | null = null;
  private pumping = false;
  private cancelTimer: (() => void) | null = null;
  private readonly stateListeners = new Set<(state: SessionState) => void>();
  private readonly closeListeners = new Set<(reason: CloseReason) => void>();

  constructor(private readonly options: PeerSessionOptions) {
    if (options.sessionId.length !== SESSION_ID_LEN)
      throw new RangeError("session id must be 16 bytes");
    this.id = hex(options.sessionId);
    this.core = new SessionCore(options.sessionId, options.config);
  }

  get state(): SessionState {
    return this.st;
  }

  get path(): SessionPath {
    return this.pathNow;
  }

  /** The peer's static key, once a link opened. */
  get remoteStatic(): Uint8Array | null {
    return this.remote;
  }

  get remoteFingerprint(): string | null {
    return this.fp;
  }

  /** Kind of the link that carries the session now, or null while there is none. */
  get linkKind(): LinkKind | null {
    return this.current?.link.kind ?? null;
  }

  /** Why the session closed, once closed. */
  get closeReason(): CloseReason | null {
    return this.closedWith;
  }

  /** Starts a handshake on `link`; when it opens it replaces the current link. */
  attach(link: Link): void {
    if (this.closedWith) {
      link.close();
      return;
    }
    let hs: NoiseHandshake;
    try {
      hs = this.options.handshake(this.options.initiator, this.remote);
    } catch (e) {
      link.close();
      throw e;
    }
    const secure = new SecureLink(link, hs, {
      clock: this.options.clock,
      fingerprint: (k) => this.options.crypto.fingerprint(k),
      protocolV: this.options.crypto.sessionVersion(),
      ...this.options.secure,
    });
    this.pendingLinks.add(secure);
    secure.onOpen(() => {
      this.adopt(secure);
    });
    secure.onMessage((plaintext) => {
      if (secure === this.current) this.run((now) => this.core.receive(plaintext, now));
    });
    secure.onClose(() => {
      this.pendingLinks.delete(secure);
      if (secure !== this.current) return;
      this.current = null;
      this.run(() => this.core.linkDown());
    });
    secure.start();
  }

  channel(name: string): Channel {
    if (!CHANNEL_NAME_RE.test(name)) throw new RangeError("channel names are 1-32 of a-z 0-9 -");
    let c = this.channels.get(name);
    if (!c) {
      c = new SessionChannel(name, this);
      this.channels.set(name, c);
      this.core.open(name);
    }
    return c;
  }

  onState(listener: (state: SessionState) => void): Off {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onClose(listener: (reason: CloseReason) => void): Off {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(): void {
    this.run(() => {
      this.core.close();
    });
  }

  /** @internal Channel.send. */
  sendOn(channel: string, message: Uint8Array, id: string | undefined): Promise<void> {
    if (this.closedWith) return Promise.reject(new SessionClosedError(this.closedWith));
    let result: SendResult;
    try {
      result = this.core.send(channel, id, message.slice(), this.options.clock.now());
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
    if (result.status === "done") return Promise.resolve();
    const key = `${channel}\n${result.id}`;
    let w = this.waiters.get(key);
    if (!w) {
      let resolve!: () => void;
      let reject!: (e: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      w = { promise, resolve, reject };
      this.waiters.set(key, w);
    }
    this.pump();
    return w.promise;
  }

  private adopt(secure: SecureLink): void {
    this.pendingLinks.delete(secure);
    if (this.closedWith) {
      secure.close("session-closed");
      return;
    }
    const key = secure.remoteStatic!;
    if (this.remote && !bytesEqual(this.remote, key)) {
      secure.close("wrong-peer");
      return;
    }
    this.remote ??= key;
    this.fp ??= secure.remoteFingerprint;
    const old = this.current;
    this.current = secure;
    this.pathNow = PATHS[secure.link.kind];
    old?.close("replaced");
    this.run((now) => {
      this.core.linkUp(now);
    });
  }

  private run(f: (now: number) => void): void {
    f(this.options.clock.now());
    this.pump();
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (let batch = this.core.drain(); batch.length > 0; batch = this.core.drain()) {
        for (const a of batch) this.apply(a);
      }
    } finally {
      this.pumping = false;
    }
    this.schedule();
  }

  private apply(a: CoreAction): void {
    switch (a.type) {
      case "tx": {
        const link = this.current;
        if (!link) return;
        try {
          link.send(a.frame);
        } catch {
          // The link failed to seal (exhausted) and closed itself; its close handler takes the link down.
        }
        return;
      }
      case "deliver":
        this.channels.get(a.channel)?.dispatch(a.payload, a.id);
        return;
      case "acked": {
        const key = `${a.channel}\n${a.id}`;
        const w = this.waiters.get(key);
        this.waiters.delete(key);
        w?.resolve();
        return;
      }
      case "state":
        this.setState(a.state);
        return;
      case "link-dead": {
        const link = this.current;
        this.current = null;
        link?.close("link-dead");
        return;
      }
      case "closed":
        this.finish(a.reason);
        return;
    }
  }

  private setState(state: SessionState): void {
    if (this.st === state) return;
    this.st = state;
    for (const l of [...this.stateListeners]) {
      try {
        l(state);
      } catch (e) {
        reportListenerError(e);
      }
    }
  }

  private finish(reason: CloseReason): void {
    this.closedWith = reason;
    this.cancelTimer?.();
    this.cancelTimer = null;
    const links = [...this.pendingLinks];
    if (this.current) links.push(this.current);
    this.current = null;
    this.pendingLinks.clear();
    for (const l of links) l.close("session-closed");
    const waiters = [...this.waiters.values()];
    this.waiters.clear();
    for (const w of waiters) w.reject(new SessionClosedError(reason));
    this.setState("closed");
    for (const l of [...this.closeListeners]) {
      try {
        l(reason);
      } catch (e) {
        reportListenerError(e);
      }
    }
  }

  private schedule(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (this.closedWith) return;
    const deadline = this.core.nextDeadline();
    if (deadline === null) return;
    const delay = Math.max(0, deadline - this.options.clock.now());
    this.cancelTimer = this.options.clock.setTimer(() => {
      this.cancelTimer = null;
      this.run((now) => {
        this.core.tick(now);
      });
    }, delay);
  }
}
