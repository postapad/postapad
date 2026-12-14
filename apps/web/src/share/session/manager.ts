// Live sessions with paired devices: which relay rooms to be in, when to start a session, the bundles being sent and
// the offers coming in. Nothing connects until there is a reason: a bundle to send, the Receive window open, a
// transfer still coming in, or "Receive while the app is open" switched on (off by default). Only relays the user
// enabled are used.
//
// Each paired device has a daily room per relay (rooms.ts). A session is bound to one relay peer in one room; when
// that peer leaves the room the session ends, and a bundle still on its way is offered again on the next session
// (same bytes, so the receiver resumes where it stopped and is not asked again). Every async step that changes the
// rooms runs through one queue; timers only retry and time out.
import {
  TransferError,
  isInitiator,
  type IncomingOffer,
  type CompletedTransfer,
  type IceServer,
  type Link,
  type OutgoingTransfer,
  type MsgId,
  type PeerId,
  type RelayClient,
  type ResumeToken,
  type RoomId,
  type SessionClock,
  type TransferErrorCode,
  type TransferProgress,
  type TransferStore,
} from "@postapad/protocol";
import type { RtcSignaling } from "../../net/rtc";
import type { DeviceCrypto } from "../crypto/loader";
import type { DevicesStore, PairRecord } from "../devices-store";
import type { DeviceKeys, IdentityStore } from "../identity";
import { relayRoomChannel, type RoomChannel } from "../pairing/relay-channel";
import { DeviceSession, type DeviceSessionEnd, type SessionPathState } from "./device-session";
import { msUntilRoomChange, roomDays } from "./rooms";
import { decodeNudge, decodeSignalFrame, type SignalPipe } from "./signal-link";

export interface ManagerDeps {
  identity: Pick<IdentityStore, "loadKeys">;
  devices: Pick<DevicesStore, "list" | "markSeen" | "subscribe">;
  crypto: () => Promise<DeviceCrypto>;
  /** Relay addresses this page may use now (enabled, allowed, and the user agreed to contact them). */
  relays: () => string[];
  /** A relay client for `url`, not started yet. */
  connect: (url: string) => RelayClient;
  /** Called with the relays about to be used, before `connect` (loads their access tokens). */
  prepare?: (urls: string[]) => Promise<void>;
  openDirect: (o: {
    iceServers: readonly IceServer[];
    initiator: boolean;
    signaling: RtcSignaling;
  }) => Promise<Link>;
  openForward: (o: {
    client: RelayClient;
    room: RoomId;
    peer: PeerId;
    /** Aborted when the session that wants the link ends. */
    signal: AbortSignal;
  }) => Promise<Link>;
  store: TransferStore;
  /** False when `size` more bytes would not fit in this origin's storage (an incoming offer is then refused). */
  canFit?: (size: number) => boolean | Promise<boolean>;
  sha256: (data: Uint8Array) => Promise<Uint8Array>;
  clock: SessionClock;
  randomBytes: (n: number) => Uint8Array;
  now: () => number;
  /** "Receive while the app is open". */
  receiveAlways: () => boolean;
  /** One window of the app listens at a time. Resolves true when this window may. */
  acquireListenLock?: () => Promise<boolean>;
  releaseListenLock?: () => void;
}

export type SendStatus = "waiting" | "connecting" | "sending" | "done" | "failed" | "canceled";

/** Why a send failed (shown to the user). */
export type SendFailure =
  | "declined"
  | "rejected"
  | "failed"
  | "hash-mismatch"
  | "canceled"
  | "no-path"
  | "no-relay"
  | "unknown-device"
  | "forward-disabled"
  | "quota-exceeded"
  | "unreachable";

export interface SendJobView {
  readonly id: number;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly name: string;
  readonly size: number;
  readonly status: SendStatus;
  readonly error: SendFailure | null;
  /** Chunks confirmed and in total (0 / 0 before the receiver accepted). */
  readonly done: number;
  readonly total: number;
  readonly path: SessionPathState | null;
}

export interface OfferView {
  readonly key: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly name: string;
  readonly size: number;
}

export interface ReceivingView {
  readonly tid: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly name: string;
  readonly done: number;
  readonly total: number;
  readonly path: SessionPathState | null;
}

export interface QuestionView {
  readonly key: string;
  readonly deviceId: string;
  readonly deviceName: string;
  /** The session is wanted for a live note: the live note UI shows the question, not the Receive dialog. */
  readonly live: boolean;
}

export type ListenState = "off" | "on" | "elsewhere" | "no-relay";

export interface ShareSessionsState {
  readonly listen: ListenState;
  readonly jobs: readonly SendJobView[];
  readonly offers: readonly OfferView[];
  readonly receiving: readonly ReceivingView[];
  /** "Continue through the relay?" questions waiting for an answer. */
  readonly questions: readonly QuestionView[];
  /** Goes up whenever a transfer was received whole (the inbox changed). */
  readonly inboxVersion: number;
}

export interface ManagerEvents {
  /** A bundle arrived whole and verified. */
  received?(name: string, deviceName: string): void;
  /** A transfer coming in ended without bytes. */
  receiveFailed?(deviceName: string, code?: TransferErrorCode): void;
}

interface Job {
  id: number;
  deviceId: string;
  name: string;
  bytes: Uint8Array;
  size: number;
  status: SendStatus;
  error: SendFailure | null;
  done: number;
  total: number;
  handle: OutgoingTransfer | null;
  /** The session the current attempt runs on. */
  on: DeviceSession | null;
}

interface Hub {
  url: string;
  client: RelayClient;
  watches: Map<RoomId, Watch>;
  dead: boolean;
}

interface Watch {
  hub: Hub;
  room: RoomId;
  deviceId: string;
  channel: RoomChannel | null;
  dropped: boolean;
}

interface Live {
  deviceId: string;
  ds: DeviceSession;
  watch: Watch;
  peer: PeerId;
  deliver(bytes: Uint8Array): void;
}

const seatKey = (url: string, room: RoomId): string => `${url} ${room}`;

const ACTIVE: readonly SendStatus[] = ["waiting", "connecting", "sending"];
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;
const NUDGES_KEPT = 256;

export class ShareSessions {
  private readonly listeners = new Set<() => void>();
  private snapshot: ShareSessionsState;
  private readonly jobs = new Map<number, Job>();
  private nextJob = 1;
  private readonly offers = new Map<string, { view: OfferView; resolve(ok: boolean): void }>();
  private readonly receiving = new Map<string, ReceivingView>();
  private readonly questions = new Map<
    string,
    { view: QuestionView; resolve(ok: boolean): void }
  >();
  private nextQuestion = 1;
  private inboxVersion = 0;
  private readonly hubs = new Map<string, Hub>();
  /**
   * How to claim back each seat this app held (relay URL and room) when its relay client gave up reconnecting. The
   * next client presents it, so the relay gives back the same seat instead of a second one next to the first (which
   * the relay still holds for a while: it fills the room and shows this device to itself as the other one).
   */
  private readonly seatClaims = new Map<string, { resume: ResumeToken; joinId: MsgId | null }>();
  private readonly live = new Map<string, Live>();
  private readonly retired = new Map<string, Set<number>>();
  private readonly servedNudges = new Set<string>();
  private readonly retryDelay = new Map<string, number>();
  private readonly retryTimers = new Map<string, () => void>();
  private pairs = new Map<string, PairRecord>();
  private keys: DeviceKeys | null = null;
  private cryptoNow: DeviceCrypto | null = null;
  private windowsOpen = 0;
  /** Callers that keep this app in its rooms for as long as they run (remote access through the relay). */
  private listenHolds = 0;
  private lockHeld = false;
  private lockAsked = false;
  private lockRefused = false;
  private noRelay = false;
  private queue: Promise<void> = Promise.resolve();
  private cancelDayTimer: (() => void) | null = null;
  private cancelResync: (() => void) | null = null;
  private resyncDelay = RETRY_MIN_MS;
  private offDevices: (() => void) | null = null;
  /** Browser tests: never open a direct link (to exercise the relay forwarder). */
  directDisabled = false;
  /** Live note shares that need a session with a device (counted: several notes may share one device). */
  private readonly liveWants = new Map<string, number>();
  private readonly sessionHooks = new Set<(deviceId: string, ds: DeviceSession) => void>();

  constructor(
    private readonly d: ManagerDeps,
    private readonly events: ManagerEvents = {},
  ) {
    this.snapshot = this.build();
  }

  // ---- public API ----

  getState(): ShareSessionsState {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Sends `bytes` (a share bundle named `name`) to a paired device. Returns the job id. */
  send(deviceId: string, bytes: Uint8Array, name: string): number {
    const job: Job = {
      id: this.nextJob++,
      deviceId,
      name,
      bytes,
      size: bytes.length,
      status: "waiting",
      error: null,
      done: 0,
      total: 0,
      handle: null,
      on: null,
    };
    this.jobs.set(job.id, job);
    this.publish();
    this.sync();
    const live = this.live.get(deviceId);
    if (live) {
      live.ds.wantData();
      if (live.ds.isOpen) this.startJob(job, live.ds);
    }
    return job.id;
  }

  /** Stops a send (tells the receiver to drop what it has). */
  cancel(jobId: number): void {
    const job = this.jobs.get(jobId);
    if (!job || !ACTIVE.includes(job.status)) return;
    job.handle?.cancel();
    this.finishJob(job, "canceled", "canceled");
  }

  /**
   * A live note share needs a session with `deviceId`: the device's rooms are joined and a session is kept (and
   * started again after it ends) until every returned release function has been called.
   */
  want(deviceId: string): () => void {
    this.liveWants.set(deviceId, (this.liveWants.get(deviceId) ?? 0) + 1);
    const live = this.live.get(deviceId);
    if (live) live.ds.wantData();
    else this.startIfPresent(deviceId);
    this.sync();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const n = (this.liveWants.get(deviceId) ?? 1) - 1;
      if (n > 0) this.liveWants.set(deviceId, n);
      else this.liveWants.delete(deviceId);
      const l = this.live.get(deviceId);
      if (
        l &&
        !this.liveWanted(deviceId) &&
        this.activeJobs(deviceId).length === 0 &&
        !this.listening()
      )
        l.ds.close("closed");
      this.sync();
    };
  }

  /**
   * Calls `fn` for every device session as it is created, before it starts: channels opened there receive
   * everything the other device sends on them. Returns the function that stops it.
   */
  onDeviceSession(fn: (deviceId: string, ds: DeviceSession) => void): () => void {
    this.sessionHooks.add(fn);
    for (const l of this.live.values()) fn(l.deviceId, l.ds);
    return () => this.sessionHooks.delete(fn);
  }

  /** The session with `deviceId` now, if any. */
  sessionWith(deviceId: string): DeviceSession | null {
    return this.live.get(deviceId)?.ds ?? null;
  }

  /** Display name of a paired device (empty when unknown). */
  nameOf(deviceId: string): string {
    return this.deviceName(deviceId);
  }

  /** Forgets a finished send. */
  dismiss(jobId: number): void {
    const job = this.jobs.get(jobId);
    if (!job || ACTIVE.includes(job.status)) return;
    this.jobs.delete(jobId);
    this.publish();
  }

  answerOffer(key: string, accept: boolean): void {
    const o = this.offers.get(key);
    if (!o) return;
    this.offers.delete(key);
    o.resolve(accept);
    this.publish();
    this.sync();
  }

  /**
   * The user cancels an incoming transfer, or discards a partial one that is not running (its chunks are deleted;
   * the sender is told when its session is live). A received bundle waiting in the inbox is never touched.
   */
  async cancelIncoming(tid: string): Promise<void> {
    const r = this.receiving.get(tid);
    const live = r ? this.live.get(r.deviceId) : undefined;
    try {
      if (live) await live.ds.endpoint.cancel(tid);
      const rec = await this.d.store.get(tid);
      if (rec?.state === "receiving") await this.d.store.delete(tid);
    } finally {
      this.receiving.delete(tid);
      this.inboxVersion++;
      this.publish();
    }
  }

  answerQuestion(key: string, yes: boolean): void {
    const q = this.questions.get(key);
    if (!q) return;
    this.questions.delete(key);
    q.resolve(yes);
    this.publish();
  }

  /**
   * Keeps this app listening in the rooms of every paired device until the returned function is called (the
   * opt-in "also reachable through paired devices' relay" of the desktop's remote access).
   */
  holdListening(): () => void {
    this.listenHolds++;
    this.sync();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.listenHolds = Math.max(0, this.listenHolds - 1);
      this.sync();
    };
  }

  /** The Receive window opened (true) or closed (false): listen while one is open. */
  setReceiveWindowOpen(open: boolean): void {
    this.windowsOpen = Math.max(0, this.windowsOpen + (open ? 1 : -1));
    this.sync();
  }

  /** Settings, relays or paired devices changed: re-check rooms. */
  sync(): void {
    this.queue = this.queue
      .then(() => this.syncNow())
      .catch((e: unknown) => {
        console.warn("share sessions: could not update the relay rooms", e);
      });
  }

  /** Ends every session and leaves every room. */
  stop(): void {
    for (const l of [...this.live.values()]) l.ds.close("closed");
    for (const hub of [...this.hubs.values()]) this.dropHub(hub);
    this.offDevices?.();
    this.offDevices = null;
    this.cancelDayTimer?.();
    this.cancelDayTimer = null;
    if (this.lockHeld) this.d.releaseListenLock?.();
    this.lockHeld = false;
  }

  // ---- what is wanted ----

  private activeJobs(deviceId: string): Job[] {
    return [...this.jobs.values()].filter(
      (j) => j.deviceId === deviceId && ACTIVE.includes(j.status),
    );
  }

  private incomingActive(): boolean {
    return this.offers.size > 0 || this.receiving.size > 0;
  }

  private listenWanted(): boolean {
    return (
      this.d.receiveAlways() ||
      this.windowsOpen > 0 ||
      this.listenHolds > 0 ||
      this.incomingActive()
    );
  }

  private listening(): boolean {
    return this.listenWanted() && (this.lockHeld || !this.d.acquireListenLock);
  }

  private liveWanted(deviceId: string): boolean {
    return (this.liveWants.get(deviceId) ?? 0) > 0;
  }

  private wantsDevice(deviceId: string): boolean {
    return this.listening() || this.activeJobs(deviceId).length > 0 || this.liveWanted(deviceId);
  }

  // ---- rooms ----

  private async syncNow(): Promise<void> {
    await this.updateLock();
    const wanted = new Set<string>();
    const jobsWithoutDevice: Job[] = [];
    if (
      this.listening() ||
      this.liveWants.size > 0 ||
      [...this.jobs.values()].some((j) => ACTIVE.includes(j.status))
    ) {
      this.offDevices ??= this.d.devices.subscribe(() => {
        this.sync();
      });
      this.pairs = new Map((await this.d.devices.list()).map((p) => [p.deviceId, p]));
      for (const job of this.jobs.values()) {
        if (!ACTIVE.includes(job.status)) continue;
        if (this.pairs.has(job.deviceId)) wanted.add(job.deviceId);
        else jobsWithoutDevice.push(job);
      }
      if (this.listening()) for (const id of this.pairs.keys()) wanted.add(id);
      for (const id of this.liveWants.keys()) if (this.pairs.has(id)) wanted.add(id);
    }
    for (const job of jobsWithoutDevice) this.finishJob(job, "failed", "unknown-device");
    // A removed device's session ends at once.
    for (const l of [...this.live.values()]) if (!wanted.has(l.deviceId)) l.ds.close("closed");

    const relays = wanted.size > 0 ? this.d.relays() : [];
    this.noRelay = wanted.size > 0 && relays.length === 0;
    if (this.noRelay)
      for (const job of this.jobs.values())
        if (job.status === "waiting") this.finishJob(job, "failed", "no-relay");

    const rooms = new Map<string, Map<RoomId, string>>(); // relay → room → device
    if (wanted.size > 0 && relays.length > 0) {
      await this.d.prepare?.(relays);
      this.cryptoNow ??= await this.d.crypto();
      this.keys ??= await this.d.identity.loadKeys();
      const keys = this.keys;
      const crypto = this.cryptoNow;
      if (keys) {
        const days = roomDays(this.d.now());
        for (const url of relays) {
          const m = new Map<RoomId, string>();
          for (const id of wanted) {
            const pair = this.pairs.get(id);
            if (!pair) continue;
            const key = crypto.pairKey(keys.noisePrivate, pair.noisePublic);
            for (const day of days) m.set(crypto.pairRoom(key, day), id);
          }
          rooms.set(url, m);
        }
      }
    }

    // Leave what is no longer wanted (a room that carries a live session stays until the session ends).
    for (const hub of [...this.hubs.values()]) {
      const want = rooms.get(hub.url);
      for (const w of [...hub.watches.values()]) {
        const inUse = [...this.live.values()].some((l) => l.watch === w);
        if (!want?.has(w.room) && !inUse) this.dropWatch(w);
      }
      if (!want && hub.watches.size === 0) this.dropHub(hub);
    }
    // Join what is wanted.
    for (const [url, m] of rooms) {
      let hub = this.hubs.get(url);
      if (!hub || hub.dead) hub = this.makeHub(url);
      for (const [room, deviceId] of m) {
        if (!hub.watches.has(room)) this.watch(hub, room, deviceId);
      }
    }

    this.cancelDayTimer?.();
    this.cancelDayTimer =
      rooms.size > 0
        ? this.d.clock.setTimer(
            () => {
              this.cancelDayTimer = null;
              this.sync();
            },
            msUntilRoomChange(this.d.now()) + 1_000,
          )
        : null;
    this.publish();
  }

  private async updateLock(): Promise<void> {
    if (!this.d.acquireListenLock) return;
    const want = this.listenWanted();
    if (want && !this.lockHeld && !this.lockAsked) {
      this.lockAsked = true;
      try {
        this.lockHeld = await this.d.acquireListenLock();
      } finally {
        this.lockAsked = false;
      }
      this.lockRefused = !this.lockHeld;
    } else if (!want && this.lockHeld) {
      this.lockHeld = false;
      this.lockRefused = false;
      this.d.releaseListenLock?.();
    } else if (!want) this.lockRefused = false;
  }

  private makeHub(url: string): Hub {
    const client = this.d.connect(url);
    const hub: Hub = { url, client, watches: new Map(), dead: false };
    this.hubs.set(url, hub);
    client.on((e) => {
      if (e.type === "state" && e.state === "closed" && !hub.dead) {
        // The relay could not be reached for good: try again later (its seats can be claimed back, see seatClaims).
        this.dropHub(hub, true);
        this.resyncLater();
      }
    });
    client.start();
    return hub;
  }

  /** `lost`: the relay connection or the room went away by itself, so its seat may still be claimed back. */
  private dropHub(hub: Hub, lost = false): void {
    if (this.hubs.get(hub.url) === hub) this.hubs.delete(hub.url);
    hub.dead = true;
    for (const w of [...hub.watches.values()]) this.dropWatch(w, lost);
    hub.client.close();
  }

  private dropWatch(w: Watch, lost = false): void {
    if (w.dropped) return;
    w.dropped = true;
    const key = seatKey(w.hub.url, w.room);
    const claim = lost ? w.hub.client.seatClaim(w.room) : null;
    if (claim) this.seatClaims.set(key, claim);
    else if (!lost) this.seatClaims.delete(key);
    if (w.hub.watches.get(w.room) === w) w.hub.watches.delete(w.room);
    for (const l of [...this.live.values()]) if (l.watch === w) l.ds.close("peer-left");
    w.channel?.dispose();
    if (w.channel) w.hub.client.leave(w.room).catch(() => undefined);
  }

  private resyncLater(): void {
    if (this.cancelResync) return;
    const delay = this.resyncDelay;
    this.resyncDelay = Math.min(60_000, this.resyncDelay * 2);
    this.cancelResync = this.d.clock.setTimer(() => {
      this.cancelResync = null;
      this.sync();
    }, delay);
  }

  private welcomed(client: RelayClient): Promise<void> {
    if (client.welcome) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const off = client.on((e) => {
        if (e.type === "welcome") {
          off();
          resolve();
        } else if (e.type === "state" && e.state === "closed") {
          off();
          reject(new Error("relay closed"));
        }
      });
    });
  }

  private watch(hub: Hub, room: RoomId, deviceId: string): void {
    const w: Watch = { hub, room, deviceId, channel: null, dropped: false };
    hub.watches.set(room, w);
    void (async () => {
      try {
        await this.welcomed(hub.client);
        const key = seatKey(hub.url, room);
        const claim = this.seatClaims.get(key);
        const joined = await hub.client.join(room, claim?.resume, claim?.joinId ?? undefined);
        this.seatClaims.delete(key);
        if (w.dropped) {
          hub.client.leave(room).catch(() => undefined);
          return;
        }
        this.resyncDelay = RETRY_MIN_MS;
        const ch = relayRoomChannel(hub.client, room, joined.peers);
        w.channel = ch;
        ch.onSignal((bytes, from) => {
          this.onSignal(w, bytes, from);
        });
        ch.onPeerChange((peer, present) => {
          if (present) this.onPeerPresent(w, peer);
          else this.onPeerGone(w, peer);
        });
        ch.onClose(() => {
          // The relay lost the room (or the connection ended): join again later.
          this.dropWatch(w, true);
          this.resyncLater();
        });
        for (const p of joined.peers) this.onPeerPresent(w, p);
      } catch {
        // Room full (the other seat not freed yet), rate limited, or the relay is gone: try again later.
        if (!w.dropped) {
          if (hub.watches.get(room) === w) hub.watches.delete(room);
          w.dropped = true;
          this.resyncLater();
        }
      }
    })();
  }

  // ---- sessions ----

  private onPeerPresent(w: Watch, peer: PeerId): void {
    if (w.dropped || this.live.has(w.deviceId)) return;
    if (this.activeJobs(w.deviceId).length > 0 || this.liveWanted(w.deviceId))
      this.startSession(w, peer);
  }

  private onPeerGone(w: Watch, peer: PeerId): void {
    const l = this.live.get(w.deviceId);
    if (l?.watch === w && l.peer === peer) l.ds.close("peer-left");
  }

  private onSignal(w: Watch, bytes: Uint8Array, from: PeerId): void {
    if (w.dropped) return;
    const l = this.live.get(w.deviceId);
    if (l) {
      if (l.watch === w && l.peer === from) l.deliver(bytes);
      return;
    }
    if (!this.wantsDevice(w.deviceId)) return;
    const pair = this.pairs.get(w.deviceId);
    if (!pair || !this.keys) return;
    const initiator = isInitiator(this.keys.noisePublic, pair.noisePublic);
    const nonce = decodeNudge(bytes);
    if (nonce !== null) {
      // The other device has something for this one and waits for us to open the session.
      if (!initiator || this.servedNudges.has(nonce)) return;
      this.servedNudges.add(nonce);
      if (this.servedNudges.size > NUDGES_KEPT) {
        const oldest = this.servedNudges.values().next().value;
        if (oldest !== undefined) this.servedNudges.delete(oldest);
      }
      this.startSession(w, from);
      return;
    }
    if (!initiator && decodeSignalFrame(bytes)) this.startSession(w, from)?.deliver(bytes);
  }

  private startSession(w: Watch, peer: PeerId): Live | null {
    const pair = this.pairs.get(w.deviceId);
    const keys = this.keys;
    const crypto = this.cryptoNow;
    if (!pair || !keys || !crypto || this.live.has(w.deviceId)) return null;
    this.retryTimers.get(w.deviceId)?.();
    this.retryTimers.delete(w.deviceId);
    const client = w.hub.client;
    const listeners = new Set<(b: Uint8Array) => void>();
    const pipe: SignalPipe = {
      send: (b) => {
        w.channel?.sendTo(b, peer).catch(() => undefined);
      },
      onMessage: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    };
    const retiredKey = `${w.room}|${String(peer)}`;
    let retired = this.retired.get(retiredKey);
    if (!retired) this.retired.set(retiredKey, (retired = new Set<number>()));
    const deviceId = w.deviceId;
    const ds = new DeviceSession({
      crypto,
      localPrivate: keys.noisePrivate,
      localPublic: keys.noisePublic,
      remotePublic: pair.noisePublic,
      pipe,
      retired,
      clock: this.d.clock,
      randomBytes: this.d.randomBytes,
      openDirect: (signaling, initiator) =>
        this.directDisabled
          ? Promise.reject(new Error("direct links are off"))
          : this.d.openDirect({ iceServers: client.welcome?.ice ?? [], initiator, signaling }),
      forward: client.welcome?.forward
        ? { open: (signal) => this.d.openForward({ client, room: w.room, peer, signal }) }
        : null,
      confirmForward: () => this.ask(deviceId),
      transfer: {
        store: this.d.store,
        ...(this.d.canFit ? { canFit: this.d.canFit } : {}),
        sha256: this.d.sha256,
        onOffer: (o) => this.offer(deviceId, o),
        onComplete: (t) => {
          this.completed(deviceId, t);
        },
        onProgress: (p) => {
          this.progress(deviceId, p);
        },
        onFailed: (f) => {
          this.receiveFailed(deviceId, f.tid, f.code);
        },
      },
      wantsData: this.activeJobs(deviceId).length > 0 || this.liveWanted(deviceId),
    });
    // Live note shares open their channels now, before anything can arrive on them.
    for (const fn of [...this.sessionHooks]) {
      try {
        fn(deviceId, ds);
      } catch (e) {
        console.warn("share sessions: a session hook failed", e);
      }
    }
    const live: Live = {
      deviceId,
      ds,
      watch: w,
      peer,
      deliver: (b) => {
        for (const l of [...listeners]) l(b);
      },
    };
    this.live.set(deviceId, live);
    ds.onOpen(() => {
      this.retryDelay.delete(deviceId);
      this.d.devices.markSeen(deviceId, this.d.now()).catch(() => undefined);
      for (const job of this.activeJobs(deviceId)) this.startJob(job, ds);
    });
    ds.onChange(() => {
      this.publish();
    });
    ds.onRefusal((reason) => {
      // Only sends fail; the session stays (a live note works on signals) and keeps retrying a data link.
      for (const job of this.activeJobs(deviceId)) this.finishJob(job, "failed", reason);
    });
    ds.onEnd((reason) => {
      this.sessionEnded(live, reason);
    });
    for (const job of this.activeJobs(deviceId))
      if (job.status === "waiting") job.status = "connecting";
    ds.start();
    this.publish();
    return live;
  }

  private sessionEnded(l: Live, reason: DeviceSessionEnd): void {
    if (this.live.get(l.deviceId) === l) this.live.delete(l.deviceId);
    for (const [key, o] of [...this.offers]) {
      if (o.view.deviceId !== l.deviceId) continue;
      this.offers.delete(key);
      o.resolve(false);
    }
    for (const [key, q] of [...this.questions]) {
      if (q.view.deviceId !== l.deviceId) continue;
      this.questions.delete(key);
      q.resolve(false);
    }
    // A partial stays stored; it resumes when the sender offers it again.
    for (const [tid, r] of [...this.receiving])
      if (r.deviceId === l.deviceId) this.receiving.delete(tid);
    for (const job of this.activeJobs(l.deviceId)) {
      if (job.on !== l.ds && job.on !== null) continue;
      job.on = null;
      job.handle = null;
      if (reason === "no-path") this.finishJob(job, "failed", "no-path");
      else job.status = "waiting";
    }
    // Something still to send (or a live share) and the device still here: a new session after a pause.
    if (this.activeJobs(l.deviceId).length > 0 || this.liveWanted(l.deviceId))
      this.retrySession(l.deviceId);
    this.publish();
    this.sync();
  }

  /** A session with `deviceId` now, when a room this page is in already holds the device. */
  private startIfPresent(deviceId: string): void {
    if (this.live.has(deviceId)) return;
    for (const hub of this.hubs.values())
      for (const w of hub.watches.values()) {
        if (w.deviceId !== deviceId || !w.channel || w.dropped) continue;
        const peer = w.channel.peers()[0];
        if (peer !== undefined) {
          this.startSession(w, peer);
          return;
        }
      }
  }

  private retrySession(deviceId: string): void {
    if (this.retryTimers.has(deviceId)) return;
    const delay = this.retryDelay.get(deviceId) ?? RETRY_MIN_MS;
    this.retryDelay.set(deviceId, Math.min(RETRY_MAX_MS, delay * 2));
    const cancel = this.d.clock.setTimer(() => {
      this.retryTimers.delete(deviceId);
      if (
        this.live.has(deviceId) ||
        (this.activeJobs(deviceId).length === 0 && !this.liveWanted(deviceId))
      )
        return;
      for (const hub of this.hubs.values())
        for (const w of hub.watches.values()) {
          if (w.deviceId !== deviceId || !w.channel || w.dropped) continue;
          const peer = w.channel.peers()[0];
          if (peer !== undefined) {
            this.startSession(w, peer);
            return;
          }
        }
    }, delay);
    this.retryTimers.set(deviceId, cancel);
  }

  // ---- sending ----

  private startJob(job: Job, ds: DeviceSession): void {
    if (!ACTIVE.includes(job.status) || job.on === ds) return;
    job.on = ds;
    job.status = "sending";
    this.publish();
    ds.endpoint.send(job.bytes, { name: job.name }).then(
      (handle) => {
        if (job.on !== ds) {
          // The job failed or was stopped meanwhile: this send must not deliver the bundle later.
          handle.cancel();
          return;
        }
        job.handle = handle;
        handle.done.then(
          () => {
            this.jobDone(job, ds);
          },
          (e: unknown) => {
            this.jobError(job, ds, e);
          },
        );
      },
      (e: unknown) => {
        this.jobError(job, ds, e);
      },
    );
  }

  private jobDone(job: Job, ds: DeviceSession): void {
    if (job.on !== ds || !ACTIVE.includes(job.status)) return;
    job.done = job.total = Math.max(job.total, 1);
    this.finishJob(job, "done", null);
  }

  private jobError(job: Job, ds: DeviceSession, e: unknown): void {
    if (job.on !== ds || !ACTIVE.includes(job.status)) return;
    job.handle = null;
    job.on = null;
    const code = e instanceof TransferError ? e.code : "failed";
    if (code === "session-closed") {
      // Offered again (same bytes) on the next session; the receiver resumes.
      job.status = "waiting";
      this.publish();
      return;
    }
    this.finishJob(job, "failed", code);
  }

  private finishJob(
    job: Job,
    status: "done" | "failed" | "canceled",
    error: SendFailure | null,
  ): void {
    job.status = status;
    job.error = error;
    job.on = null;
    // A failed send stops for good: a data link that opens later must not deliver it after the user saw "failed".
    if (status === "failed") job.handle?.cancel();
    job.handle = null;
    job.bytes = new Uint8Array(0);
    // Nothing left for this device and nobody listening here: end the session, so the rooms can be left.
    const l = this.live.get(job.deviceId);
    if (
      l &&
      this.activeJobs(job.deviceId).length === 0 &&
      !this.listening() &&
      !this.liveWanted(job.deviceId)
    )
      l.ds.close("closed");
    this.publish();
    this.sync();
  }

  // ---- receiving ----

  private deviceName(deviceId: string): string {
    return this.pairs.get(deviceId)?.name ?? "";
  }

  private offer(deviceId: string, o: IncomingOffer): Promise<boolean> {
    const key = `${deviceId}:${o.tid}`;
    this.offers.get(key)?.resolve(false);
    return new Promise<boolean>((resolve) => {
      this.offers.set(key, {
        view: { key, deviceId, deviceName: this.deviceName(deviceId), name: o.name, size: o.size },
        resolve: (ok) => {
          if (ok)
            this.receiving.set(o.tid, {
              tid: o.tid,
              deviceId,
              deviceName: this.deviceName(deviceId),
              name: o.name,
              done: 0,
              total: 0,
              path: this.live.get(deviceId)?.ds.path ?? null,
            });
          resolve(ok);
        },
      });
      this.publish();
      this.sync();
    });
  }

  private progress(deviceId: string, p: TransferProgress): void {
    if (p.direction === "send") {
      const job = [...this.jobs.values()].find(
        (j) => j.deviceId === deviceId && j.handle?.tid === p.tid,
      );
      if (job) {
        job.done = p.done;
        job.total = p.total;
      }
    } else {
      const r = this.receiving.get(p.tid);
      this.receiving.set(p.tid, {
        tid: p.tid,
        deviceId,
        deviceName: this.deviceName(deviceId),
        name: r?.name ?? "",
        done: p.done,
        total: p.total,
        path: this.live.get(deviceId)?.ds.path ?? null,
      });
    }
    this.publish();
  }

  private completed(deviceId: string, t: CompletedTransfer): void {
    this.receiving.delete(t.tid);
    this.inboxVersion++;
    this.events.received?.(t.name, this.deviceName(deviceId));
    this.publish();
    this.sync();
  }

  private receiveFailed(deviceId: string, tid: string, code?: TransferErrorCode): void {
    this.receiving.delete(tid);
    this.events.receiveFailed?.(this.deviceName(deviceId), code);
    this.publish();
    this.sync();
  }

  private ask(deviceId: string): Promise<boolean> {
    const key = `q${String(this.nextQuestion++)}`;
    return new Promise<boolean>((resolve) => {
      this.questions.set(key, {
        view: {
          key,
          deviceId,
          deviceName: this.deviceName(deviceId),
          live: this.liveWanted(deviceId),
        },
        resolve,
      });
      this.publish();
    });
  }

  // ---- state ----

  private build(): ShareSessionsState {
    const listen: ListenState = !this.listenWanted()
      ? "off"
      : this.lockRefused
        ? "elsewhere"
        : this.noRelay
          ? "no-relay"
          : "on";
    return {
      listen,
      jobs: [...this.jobs.values()].map((j) => ({
        id: j.id,
        deviceId: j.deviceId,
        deviceName: this.deviceName(j.deviceId),
        name: j.name,
        size: j.size,
        status: j.status,
        error: j.error,
        done: j.done,
        total: j.total,
        path: this.live.get(j.deviceId)?.ds.path ?? null,
      })),
      offers: [...this.offers.values()].map((o) => o.view),
      receiving: [...this.receiving.values()].map((r) => ({
        ...r,
        path: this.live.get(r.deviceId)?.ds.path ?? r.path,
      })),
      questions: [...this.questions.values()].map((q) => q.view),
      inboxVersion: this.inboxVersion,
    };
  }

  private publish(): void {
    this.snapshot = this.build();
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch (e) {
        console.warn("share sessions: a listener failed", e);
      }
    }
  }
}
