// A live session with one paired device (docs/SESSION.md, docs/TRANSFER.md): the Noise KK handshake and the first
// frames go over relay signals, then the session moves to a WebRTC data channel whose negotiation travels inside the
// encrypted session (channel `link`), never as plain relay signals. When no direct channel opens within the ICE
// timeout and the relay offers its forwarder, the user is asked once per session; yes moves the session to the
// forwarder ("Relayed"), no ends it. A `TransferEndpoint` runs on the `transfer` channel.
//
// Roles are fixed by the two Noise public keys (the lower one initiates): the initiator opens every signal link and
// drives the WebRTC attempts; the responder follows. A responder that has something to send nudges the initiator.
// Timers here only time out and retry; they never order work.
import {
  PeerSession,
  TRANSFER_CHANNEL,
  TransferEndpoint,
  isInitiator,
  pairedHandshakes,
  type Channel,
  type CloseReason,
  type Link,
  type Off,
  type SessionClock,
  type SessionCrypto,
  type TransferEndpointOptions,
} from "@postapad/protocol";
import type { RtcSignaling } from "../../net/rtc";
import type { DeviceCrypto } from "../crypto/loader";
import { SignalLinks, encodeNudge, type SignalPipe } from "./signal-link";

/** Where the session's data goes now. `connecting`: no direct or forwarded link yet. */
export type SessionPathState = "connecting" | "direct" | "relayed";

/** Why a device session ended. */
export type DeviceSessionEnd =
  | CloseReason
  /** The other device left the relay room. */
  | "peer-left"
  /** No direct link, and the relay forwarder was not offered or not allowed. */
  | "no-path"
  /** The session never opened. */
  | "timeout";

/**
 * Why no data link could be had, reported while the session stays alive on its relay-signal link (live notes keep
 * working there): the relay refused to forward (forwarder off, quota used up), or data links kept failing.
 */
export type DataLinkRefusal = "forward-disabled" | "quota-exceeded" | "unreachable";

export const LINK_CHANNEL = "link";
/** A session that has not opened by then ends with `timeout`. */
export const SESSION_OPEN_TIMEOUT_MS = 45_000;
/** The responder repeats its nudge this often until the session opens. */
export const NUDGE_EVERY_MS = 3_000;
const RELINK_MIN_MS = 1_000;
const RELINK_MAX_MS = 30_000;
/**
 * A data link that closed before carrying the session is tried again after this long, doubling with each such failure
 * in a row up to UPGRADE_RETRY_MAX_MS. Transient failures only stretch the wait; a bounded run of them
 * (MAX_DATA_LINK_FAILURES) reports `unreachable`, so the user is not left on "Connecting" for good.
 */
const UPGRADE_RETRY_MS = 2_000;
const UPGRADE_RETRY_MAX_MS = 30_000;
/** This many data links in a row that never carried the session (about 90 s with the backoff) report `unreachable`. */
export const MAX_DATA_LINK_FAILURES = 6;

// Control messages on the `link` channel.
const CTL_RTC = 1;
const CTL_FORWARD = 2;
const CTL_FORWARD_DECLINED = 3;
const CTL_WANT_LINK = 4;
const CTL_NO_PATH = 5;
/** Payload: one byte, the REFUSALS index. Tells the other device why no data link can be had (the session goes on). */
const CTL_ENDED = 6;
const REFUSALS = ["forward-disabled", "quota-exceeded", "unreachable"] as const;
type Refusal = DataLinkRefusal;

export interface DeviceSessionDeps {
  crypto: Pick<
    DeviceCrypto,
    "sessionHandshake" | "pairingHandshake" | "fingerprint" | "sessionVersion"
  >;
  localPrivate: Uint8Array;
  localPublic: Uint8Array;
  remotePublic: Uint8Array;
  /** Signals to and from the other device's relay peer. */
  pipe: SignalPipe;
  /** Signal-link generations already used with this peer. */
  retired?: Set<number>;
  clock: SessionClock;
  randomBytes(n: number): Uint8Array;
  /** A WebRTC link negotiated through `signaling` (inside this session). Rejects when none opens in time. */
  openDirect(signaling: RtcSignaling, initiator: boolean): Promise<Link>;
  /**
   * The relay forwarder, or null when the relay does not offer it. `open` waits out a cut of the relay connection;
   * `signal` is aborted when the session ends, which stops that wait.
   */
  forward: { open(signal: AbortSignal): Promise<Link> } | null;
  /** Asks the user whether to go through the relay forwarder. Called at most once per session. */
  confirmForward(): Promise<boolean>;
  /** The transfer endpoint's options (the channel and the peer come from the session). */
  transfer: Omit<TransferEndpointOptions, "channel" | "peer">;
  /** This side has something to send: move to a data link at once. */
  wantsData?: boolean;
  openTimeoutMs?: number;
}

const u32 = (n: number): Uint8Array => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, false);
  return b;
};

function control(type: number, attempt?: number, payload?: Uint8Array): Uint8Array {
  const head = attempt === undefined ? 1 : 5;
  const out = new Uint8Array(head + (payload?.length ?? 0));
  out[0] = type;
  if (attempt !== undefined) out.set(u32(attempt), 1);
  if (payload) out.set(payload, head);
  return out;
}

export class DeviceSession {
  readonly session: PeerSession;
  readonly endpoint: TransferEndpoint;
  readonly initiator: boolean;
  /** Fingerprint of the other device. */
  readonly peerFingerprint: string;
  private readonly signals: SignalLinks;
  private readonly ctl: Channel;
  private readonly changeListeners = new Set<() => void>();
  private readonly endListeners = new Set<(reason: DeviceSessionEnd) => void>();
  private readonly openListeners = new Set<() => void>();
  private readonly refusalListeners = new Set<(reason: DataLinkRefusal) => void>();
  private ended: DeviceSessionEnd | null = null;
  private opened = false;
  private dataWanted: boolean;
  private upgrading = false;
  private attempt = 0;
  private rtcSignals: {
    attempt: number;
    queue: Uint8Array[];
    listener: ((m: Uint8Array) => void) | null;
  } | null = null;
  private forwardAnswer: Promise<boolean> | null = null;
  private dataLinkFailures = 0;
  private cancelUpgradeRetry: (() => void) | null = null;
  private relinkDelay = RELINK_MIN_MS;
  private cancelRelink: (() => void) | null = null;
  private cancelNudge: (() => void) | null = null;
  private cancelOpenTimer: (() => void) | null = null;
  private readonly offs: Off[] = [];
  /** Aborted when the session ends: stops a forward link open that waits for the relay connection. */
  private readonly endSignal = new AbortController();

  constructor(private readonly d: DeviceSessionDeps) {
    this.initiator = isInitiator(d.localPublic, d.remotePublic);
    this.dataWanted = d.wantsData === true;
    this.peerFingerprint = d.crypto.fingerprint(d.remotePublic);
    const sessionCrypto: SessionCrypto = {
      Handshake: {
        session: (i, local, remote) => d.crypto.sessionHandshake(i, local, remote),
        pairing: (i, local, psk) => d.crypto.pairingHandshake(i, local, psk),
      },
      fingerprint: (k) => d.crypto.fingerprint(k),
      sessionVersion: () => d.crypto.sessionVersion(),
    };
    this.session = new PeerSession({
      initiator: this.initiator,
      handshake: pairedHandshakes(sessionCrypto, d.localPrivate, d.remotePublic),
      crypto: sessionCrypto,
      clock: d.clock,
      sessionId: d.randomBytes(16),
    });
    this.signals = new SignalLinks({
      pipe: d.pipe,
      role: this.initiator ? "initiator" : "responder",
      ...(d.retired ? { retired: d.retired } : {}),
      onIncoming: (link) => {
        this.attach(link);
      },
    });
    this.ctl = this.session.channel(LINK_CHANNEL);
    this.endpoint = new TransferEndpoint({
      ...d.transfer,
      channel: this.session.channel(TRANSFER_CHANNEL),
      peer: this.peerFingerprint,
    });
    this.offs.push(
      this.ctl.onMessage((m) => {
        this.onControl(m);
      }),
      this.session.onState((state) => {
        this.onSessionState(state);
      }),
      this.session.onClose((reason) => {
        this.end(reason);
      }),
    );
  }

  /** Where data goes now. */
  get path(): SessionPathState {
    const k = this.session.linkKind;
    if (k === "webrtc-dc" || k === "memory" || k === "ws-direct") return "direct";
    if (k === "relay-forward") return "relayed";
    return "connecting";
  }

  get isOpen(): boolean {
    return this.ended === null && this.session.state === "open";
  }

  get endReason(): DeviceSessionEnd | null {
    return this.ended;
  }

  /** Read after an await (the session may have ended meanwhile). */
  private isEnded(): boolean {
    return this.ended !== null;
  }

  onChange(listener: () => void): Off {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Called once, when the session first opens (the other device proved its key). */
  onOpen(listener: () => void): Off {
    this.openListeners.add(listener);
    return () => this.openListeners.delete(listener);
  }

  onEnd(listener: (reason: DeviceSessionEnd) => void): Off {
    this.endListeners.add(listener);
    return () => this.endListeners.delete(listener);
  }

  /** Starts the session: the initiator opens the first signal link; a responder with data nudges the initiator. */
  start(): void {
    if (this.ended) return;
    this.cancelOpenTimer = this.d.clock.setTimer(() => {
      this.cancelOpenTimer = null;
      if (!this.opened) this.end("timeout");
    }, this.d.openTimeoutMs ?? SESSION_OPEN_TIMEOUT_MS);
    if (this.initiator) this.relink();
    else if (this.dataWanted) this.nudge(this.d.randomBytes(8));
  }

  /** This side now has something to send. */
  wantData(): void {
    if (this.ended) return;
    if (this.dataWanted) {
      // A new send on a session that already gave up on data links: count afresh (so `unreachable` is reported
      // again if it fails again) and try now instead of after the long pause.
      if (this.opened && this.dataLinkFailures > 0) {
        this.dataLinkFailures = 0;
        this.cancelUpgradeRetry?.();
        this.cancelUpgradeRetry = null;
        this.requestUpgrade(); // does nothing unless the session is on its signal link
      }
      return;
    }
    this.dataWanted = true;
    if (!this.opened) {
      if (!this.initiator) this.nudge(this.d.randomBytes(8));
      return;
    }
    this.requestUpgrade();
  }

  /** Ends the session (a graceful close tells the other device). */
  close(reason: DeviceSessionEnd = "closed"): void {
    this.end(reason);
  }

  // ---- links ----

  private attach(link: Link): void {
    if (this.ended) {
      link.close();
      return;
    }
    const data = link.kind !== "relay-signal";
    link.onClose((reason) => {
      if (this.isEnded()) return;
      if (data && (reason === "forward-disabled" || reason === "quota-exceeded"))
        this.refused(reason, true);
      if (!this.initiator) return;
      const now = this.session.linkKind;
      if (now === null) this.scheduleRelink();
      // A data link that never carried the session (its handshake failed): try again after a pause.
      else if (data && now === "relay-signal" && this.dataWanted) this.dataLinkFailed();
    });
    try {
      this.session.attach(link);
    } catch {
      link.close();
    }
  }

  /** Initiator: a fresh signal link now. */
  private relink(): void {
    if (this.ended) return;
    try {
      this.attach(this.signals.open());
    } catch {
      /* stopped */
    }
  }

  private scheduleRelink(): void {
    if (this.cancelRelink || this.ended) return;
    const delay = this.relinkDelay;
    this.relinkDelay = Math.min(RELINK_MAX_MS, this.relinkDelay * 2);
    this.cancelRelink = this.d.clock.setTimer(() => {
      this.cancelRelink = null;
      if (!this.ended && this.session.linkKind === null) this.relink();
    }, delay);
  }

  /** Reports a refusal to listeners (the send jobs fail) and tells the other device; the session itself goes on. */
  private refused(reason: Refusal, tell: boolean): void {
    if (tell) this.send(control(CTL_ENDED, 0, Uint8Array.of(REFUSALS.indexOf(reason))));
    for (const l of [...this.refusalListeners]) l(reason);
  }

  /** Called when no data link can be had (see `DataLinkRefusal`). The session stays open and keeps retrying. */
  onRefusal(listener: (reason: DataLinkRefusal) => void): Off {
    this.refusalListeners.add(listener);
    return () => this.refusalListeners.delete(listener);
  }

  private dataLinkFailed(): void {
    this.dataLinkFailures++;
    // Once per run of failures; the retries go on with the capped backoff (a live note may still work on signals).
    if (this.dataLinkFailures === MAX_DATA_LINK_FAILURES) this.refused("unreachable", true);
    if (this.cancelUpgradeRetry) return;
    const delay = Math.min(
      UPGRADE_RETRY_MAX_MS,
      UPGRADE_RETRY_MS * 2 ** Math.min(this.dataLinkFailures - 1, 8),
    );
    this.cancelUpgradeRetry = this.d.clock.setTimer(() => {
      this.cancelUpgradeRetry = null;
      if (!this.isEnded() && this.session.linkKind === "relay-signal") void this.upgrade();
    }, delay);
  }

  /** Asks the initiator to open a link, until the session has one (again). */
  private nudge(nonce: Uint8Array, fresh = false): void {
    this.cancelNudge?.();
    const send = (): void => {
      if (this.ended || this.session.state === "open") return;
      // A new nonce each time after the session was open: the other side may have restarted (a reload) and then
      // has no memory of the first nudge.
      this.d.pipe.send(encodeNudge(fresh ? this.d.randomBytes(8) : nonce));
      this.cancelNudge = this.d.clock.setTimer(send, NUDGE_EVERY_MS);
    };
    send();
  }

  private onSessionState(state: string): void {
    if (state === "open") {
      this.relinkDelay = RELINK_MIN_MS;
      // The session runs on a data link: that path works. Only data links that never carried it, in a row, stretch the
      // wait before the next try; a link that worked and was cut later (even one that went silent) starts again.
      if (this.session.linkKind !== null && this.session.linkKind !== "relay-signal")
        this.dataLinkFailures = 0;
      if (!this.opened) {
        this.opened = true;
        this.cancelOpenTimer?.();
        this.cancelOpenTimer = null;
        for (const l of [...this.openListeners]) l();
      }
      this.cancelNudge?.();
      this.cancelNudge = null;
      if (this.session.linkKind === "relay-signal" && this.dataWanted) this.requestUpgrade();
    } else if (state === "reconnecting" && this.initiator && this.session.linkKind === null) {
      this.scheduleRelink();
    } else if (state === "reconnecting" && !this.initiator && this.dataWanted) {
      // Only the initiator can open a link. If the other device was reloaded it does not know this session exists,
      // so ask it to come and open one.
      this.nudge(this.d.randomBytes(8), true);
    }
    this.emitChange();
  }

  private requestUpgrade(): void {
    if (this.session.linkKind !== "relay-signal") return;
    if (this.initiator) void this.upgrade();
    else this.send(control(CTL_WANT_LINK));
  }

  // ---- moving to a data link ----

  /** The negotiation pipe of one WebRTC attempt; messages of other attempts are dropped. */
  private signalingFor(attempt: number): RtcSignaling {
    const queue = this.rtcSignals?.attempt === attempt ? this.rtcSignals.queue : [];
    const slot = { attempt, queue, listener: null as ((m: Uint8Array) => void) | null };
    this.rtcSignals = slot;
    return {
      send: (m) => {
        this.send(control(CTL_RTC, attempt, m));
      },
      onMessage: (listener) => {
        slot.listener = listener;
        for (const m of slot.queue.splice(0)) listener(m);
        return () => {
          if (slot.listener === listener) slot.listener = null;
        };
      },
    };
  }

  /** Initiator: try WebRTC, then the forwarder. */
  private async upgrade(): Promise<void> {
    if (this.upgrading || this.ended) return;
    this.upgrading = true;
    const attempt = ++this.attempt;
    try {
      const link = await this.d.openDirect(this.signalingFor(attempt), true);
      this.attach(link);
    } catch {
      await this.fallback(attempt);
    } finally {
      this.upgrading = false;
    }
  }

  private askForward(): Promise<boolean> {
    this.forwardAnswer ??= this.d.confirmForward().catch(() => false);
    return this.forwardAnswer;
  }

  private async fallback(attempt: number): Promise<void> {
    if (this.ended) return;
    if (!this.d.forward) {
      this.send(control(CTL_NO_PATH, attempt));
      this.end("no-path");
      return;
    }
    if (!(await this.askForward())) {
      this.send(control(CTL_FORWARD_DECLINED, attempt));
      this.end("no-path");
      return;
    }
    if (this.isEnded()) return;
    this.send(control(CTL_FORWARD, attempt));
    await this.openForward();
  }

  private async openForward(): Promise<void> {
    try {
      const link = await this.d.forward!.open(this.endSignal.signal);
      this.attach(link);
    } catch {
      // The forwarder could not be opened (`forward.open` waits out a cut of the relay connection, so this is rarer
      // than a cut): the initiator tries again after a growing pause (a responder just waits for the initiator's next
      // attempt).
      if (this.initiator && !this.isEnded() && this.session.linkKind === "relay-signal")
        this.dataLinkFailed();
    }
  }

  private onControl(m: Uint8Array): void {
    if (this.ended || m.length === 0) return;
    const type = m[0]!;
    if (type === CTL_WANT_LINK) {
      this.dataWanted = true;
      if (this.initiator && this.session.linkKind === "relay-signal") void this.upgrade();
      return;
    }
    if (m.length < 5) return;
    const attempt = new DataView(m.buffer, m.byteOffset, m.byteLength).getUint32(1, false);
    switch (type) {
      case CTL_RTC: {
        const payload = m.slice(5);
        if (!this.initiator && attempt > this.attempt) {
          // The initiator started a new WebRTC attempt: answer it.
          this.attempt = attempt;
          const signaling = this.signalingFor(attempt);
          this.deliverRtc(attempt, payload);
          void this.d.openDirect(signaling, false).then(
            (link) => {
              this.attach(link);
            },
            () => undefined, // the initiator decides what comes next
          );
          return;
        }
        this.deliverRtc(attempt, payload);
        return;
      }
      case CTL_FORWARD:
        if (this.initiator) return;
        void (async () => {
          if (!this.d.forward || !(await this.askForward())) {
            this.send(control(CTL_FORWARD_DECLINED, attempt));
            this.end("no-path");
            return;
          }
          await this.openForward();
        })();
        return;
      case CTL_ENDED: {
        const why: Refusal | undefined = REFUSALS[m[5] ?? -1];
        if (why) this.refused(why, false);
        return;
      }
      case CTL_FORWARD_DECLINED:
      case CTL_NO_PATH:
        this.end("no-path");
        return;
      default:
    }
  }

  private deliverRtc(attempt: number, payload: Uint8Array): void {
    const slot = this.rtcSignals;
    if (slot?.attempt !== attempt) return;
    if (slot.listener) slot.listener(payload);
    else if (slot.queue.length < 128) slot.queue.push(payload);
  }

  private send(m: Uint8Array): void {
    this.ctl.send(m).catch(() => undefined);
  }

  // ---- end ----

  private emitChange(): void {
    for (const l of [...this.changeListeners]) l();
  }

  private end(reason: DeviceSessionEnd): void {
    if (this.ended) return;
    this.ended = reason;
    for (const cancel of [
      this.cancelRelink,
      this.cancelNudge,
      this.cancelOpenTimer,
      this.cancelUpgradeRetry,
    ])
      cancel?.();
    this.cancelRelink = this.cancelNudge = this.cancelOpenTimer = this.cancelUpgradeRetry = null;
    this.endSignal.abort();
    // The endpoint first: running sends fail with `session-closed` and can be offered again on a new session.
    this.endpoint.close();
    this.session.close();
    this.signals.stop();
    for (const off of this.offs.splice(0)) off();
    for (const l of [...this.endListeners]) l(reason);
    this.emitChange();
  }
}
