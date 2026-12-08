// Relay client (DOM-free): connect, hello/auth, request ids, signal dedup, resume, reconnect with backoff.
// The WebSocket, the clock and the randomness are injected; timers here only schedule timeouts, pings and
// reconnects, they never order operations. Contract: docs/PROTOCOL.md (message ids, resume, timeouts).
import {
  ACTIVE_RECONNECT_MS,
  BACKOFF_BASE_MS,
  BACKOFF_CAP_MS,
  CONNECT_TIMEOUT_MS,
  DEDUP_WINDOW_SEC,
  PING_INTERVAL_MS,
  PROTOCOL_V,
  RECONNECT_TRIES,
  REPLY_TIMEOUT_MS,
} from "./gen/constants";
import type {
  Allocated,
  ClientMessage,
  ErrorCode,
  Joined,
  MsgId,
  PeerEvent,
  PeerId,
  RelayMessage,
  ResumeToken,
  RoomId,
  Welcome,
} from "./gen/types";
import { decodeRelayMessage, encodeClientMessage, isFatal } from "./codec";
import { checkAuthToken, checkClientName, msgIdFrom } from "./ids";
import type { Off } from "./transport";

/** The part of a WebSocket the client uses. `apps/web/src/net/relay` adapts the real one. */
export interface RelaySocket {
  binaryType: string;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** Time and randomness, injected so tests are deterministic. */
export interface RelayClock {
  /** Milliseconds since the epoch (message ids, dedup window). */
  now(): number;
  /** Schedules `fn`; returns a function that cancels it. */
  setTimer(fn: () => void, ms: number): () => void;
  /** Uniform in [0, 1). */
  random(): number;
  /** `n` random bytes (message ids). */
  randomBytes(n: number): Uint8Array;
}

export type RelayState = "idle" | "connecting" | "open" | "reconnecting" | "closed";

export type RelayEvent =
  | { type: "state"; state: RelayState; reason?: string }
  | { type: "welcome"; welcome: Welcome }
  | { type: "peer"; peer: PeerEvent }
  | { type: "signal"; id: MsgId; room: RoomId; from: PeerId; body: string }
  | { type: "binary"; bytes: Uint8Array }
  /** A room was re-joined with its resume token after a reconnect. */
  | { type: "rejoined"; joined: Joined }
  /** The relay refused the resume (seat freed, room gone): the caller must join again. */
  | { type: "room-lost"; room: RoomId; code: ErrorCode | "disconnected" }
  /** An `error` frame that is not the reply to a request, or any fatal error. */
  | { type: "error"; code: ErrorCode; retryAfterMs?: number; fatal: boolean };

export interface RelayClientOptions {
  /** `wss://...` (or loopback `ws://`) URL. Never contains the token. */
  url: string;
  /** Client name and version, no user information. */
  clientName: string;
  /** Access token for auth mode `token`; sent only inside `hello`. */
  authToken?: string;
  createSocket(url: string): RelaySocket;
  clock: RelayClock;
  /** True while a transfer is running: reconnect keeps trying for ACTIVE_RECONNECT_MS instead of a few tries. */
  isTransferActive?: () => boolean;
}

/** A request that failed: the relay answered `error`, or the client gave up. */
export class RelayRequestError extends Error {
  constructor(
    readonly code: ErrorCode | "timeout" | "disconnected" | "closed",
    readonly retryAfterMs?: number,
  ) {
    super(`relay request failed: ${code}`);
    this.name = "RelayRequestError";
  }
}

interface Pending {
  msg: ClientMessage & { id: MsgId };
  resolve: (m: RelayMessage) => void;
  reject: (e: RelayRequestError) => void;
  cancel: (() => void) | null;
  /** Kept across a reconnect and sent again with the same id; false = fail on disconnect. */
  retain: boolean;
  /** Sent on the current connection. */
  sent: boolean;
}

/** Delay before reconnect attempt `attempt` (0-based): full jitter over min(cap, base * 2^attempt). */
export function backoffDelay(attempt: number, random: number): number {
  const ceiling = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 30));
  return Math.floor(random * ceiling);
}

export class RelayClient {
  private state: RelayState = "idle";
  private socket: RelaySocket | null = null;
  private gen = 0;
  private welcomed = false;
  private welcomeInfo: Welcome | null = null;
  private pending = new Map<MsgId, Pending>();
  private rooms = new Map<RoomId, ResumeToken>();
  /**
   * The id of a rejoin per room that got no reply. The relay may have acted on it and rotated the seat's token, so
   * the next try repeats that id (the relay matches a seat by the id of the join that made it, PROTOCOL.md section 7).
   */
  private rejoinIds = new Map<RoomId, MsgId>();
  private seen = new Map<string, number>();
  private listeners = new Set<(e: RelayEvent) => void>();
  private cancelConnect: (() => void) | null = null;
  private cancelPing: (() => void) | null = null;
  private cancelReconnect: (() => void) | null = null;
  private attempts = 0;
  private downSince: number | null = null;
  private minDelayMs = 0;

  constructor(private readonly o: RelayClientOptions) {
    const bad = checkClientName(o.clientName) ?? (o.authToken ? checkAuthToken(o.authToken) : null);
    if (bad) throw new RangeError(bad);
  }

  get currentState(): RelayState {
    return this.state;
  }
  get welcome(): Welcome | null {
    return this.welcomeInfo;
  }
  /** Rooms this client is in, with the latest resume token of each. */
  get joinedRooms(): ReadonlyMap<RoomId, ResumeToken> {
    return this.rooms;
  }

  /**
   * What claims this client's seat in `room` back, for another client after this one closed: the latest resume token
   * and the id of a rejoin that got no reply (repeat it in `join`), or null when it holds no seat there.
   */
  seatClaim(room: RoomId): { resume: ResumeToken; joinId: MsgId | null } | null {
    const resume = this.rooms.get(room);
    return resume === undefined ? null : { resume, joinId: this.rejoinIds.get(room) ?? null };
  }

  on(listener: (e: RelayEvent) => void): Off {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Opens the connection (idle only). */
  start(): void {
    if (this.state !== "idle") return;
    this.connect();
  }

  /** Closes for good; pending requests fail with `closed`. */
  close(): void {
    if (this.state === "closed") return;
    this.shutdown("closed by caller");
  }

  allocate(): Promise<Allocated> {
    return this.request({ t: "allocate", id: this.newId() }).then(asAllocated);
  }

  /**
   * Joins a room; `resume` reclaims an earlier seat, and `joinId` repeats a join that may have reached the relay
   * without its reply (see `seatClaim`). The fresh token comes back in `joined.resume`.
   */
  join(room: RoomId, resume?: ResumeToken, joinId?: MsgId): Promise<Joined> {
    const id = joinId ?? this.newId();
    const msg: ClientMessage & { id: MsgId } =
      resume === undefined ? { t: "join", id, room } : { t: "join", id, room, resume };
    return this.request(msg).then((m) => {
      const joined = asJoined(m);
      this.rooms.set(joined.room, joined.resume);
      this.rejoinIds.delete(joined.room);
      return joined;
    });
  }

  /** Sends an opaque `signal`; resolves on the relay's ack. A resend after reconnect keeps the same id. */
  signal(room: RoomId, body: string, to?: PeerId): Promise<void> {
    const id = this.newId();
    const msg: ClientMessage & { id: MsgId } =
      to === undefined ? { t: "signal", id, room, body } : { t: "signal", id, room, to, body };
    return this.request(msg).then(() => undefined);
  }

  closeNameplate(room: RoomId): Promise<void> {
    return this.request({ t: "close-nameplate", id: this.newId(), room }).then(() => undefined);
  }

  leave(room: RoomId): Promise<void> {
    this.rooms.delete(room);
    this.rejoinIds.delete(room);
    return this.request({ t: "leave", id: this.newId(), room }).then(() => undefined);
  }

  /** Forwarder frame (only when `welcome.forward`); dropped silently when not connected. */
  sendBinary(bytes: Uint8Array): boolean {
    if (!this.welcomed || !this.socket) return false;
    this.socket.send(bytes);
    return true;
  }

  // ---- connection -----------------------------------------------------------------------------

  private emit(e: RelayEvent): void {
    for (const l of [...this.listeners]) l(e);
  }

  private setState(state: RelayState, reason?: string): void {
    if (this.state === state) return;
    this.state = state;
    this.emit(reason === undefined ? { type: "state", state } : { type: "state", state, reason });
  }

  private newId(): MsgId {
    return msgIdFrom(this.o.clock.now(), this.o.clock.randomBytes(10));
  }

  private connect(): void {
    const gen = ++this.gen;
    this.welcomed = false;
    this.setState(this.attempts === 0 && this.downSince === null ? "connecting" : "reconnecting");
    let sock: RelaySocket;
    try {
      sock = this.o.createSocket(this.o.url);
    } catch {
      this.cancelConnect = this.o.clock.setTimer(() => this.lost(gen, "connect failed"), 0);
      return;
    }
    this.socket = sock;
    sock.binaryType = "arraybuffer";
    sock.onopen = () => {
      if (gen !== this.gen) return;
      const hello: ClientMessage = this.o.authToken
        ? {
            t: "hello",
            v: PROTOCOL_V,
            client: this.o.clientName,
            auth: { token: this.o.authToken },
          }
        : { t: "hello", v: PROTOCOL_V, client: this.o.clientName };
      sock.send(encodeClientMessage(hello));
    };
    sock.onmessage = (ev) => {
      if (gen === this.gen) this.onFrame(gen, ev.data);
    };
    sock.onerror = () => undefined; // `onclose` always follows
    sock.onclose = (ev) => this.lost(gen, ev.reason || `closed (${ev.code})`);
    // One deadline from socket creation to `welcome`.
    this.cancelConnect = this.o.clock.setTimer(() => {
      if (gen === this.gen && !this.welcomed) this.lost(gen, "connect timeout");
    }, CONNECT_TIMEOUT_MS);
  }

  private onFrame(gen: number, data: unknown): void {
    if (typeof data === "string") {
      let msg: RelayMessage;
      try {
        msg = decodeRelayMessage(data);
      } catch {
        this.lost(gen, "bad frame from relay");
        return;
      }
      this.onMessage(gen, msg);
    } else if (data instanceof ArrayBuffer) {
      this.emit({ type: "binary", bytes: new Uint8Array(data) });
    } else if (data instanceof Uint8Array) {
      this.emit({ type: "binary", bytes: data });
    }
  }

  private onMessage(gen: number, msg: RelayMessage): void {
    switch (msg.t) {
      case "welcome":
        this.onWelcome(gen, msg);
        return;
      case "signal": {
        if (this.isDuplicate(msg.from, msg.id)) return;
        this.emit({ type: "signal", id: msg.id, room: msg.room, from: msg.from, body: msg.body });
        return;
      }
      case "peer":
        this.emit({ type: "peer", peer: { room: msg.room, peer: msg.peer, state: msg.state } });
        return;
      case "error":
        this.onError(msg.re, msg.code, msg.retryAfterMs);
        return;
      default: {
        // allocated, joined, ack, pong: replies carrying `re`.
        const p = this.pending.get(msg.re);
        if (p) this.settle(p, msg);
      }
    }
  }

  private onError(re: MsgId | undefined, code: ErrorCode, retryAfterMs: number | undefined): void {
    const fatal = isFatal(code);
    if (re !== undefined) {
      const p = this.pending.get(re);
      if (p) this.fail(p, new RelayRequestError(code, retryAfterMs));
      if (!fatal) return;
    }
    if (fatal) {
      this.emit({ type: "error", code, fatal: true });
      this.shutdown(code);
      return;
    }
    if (retryAfterMs !== undefined) this.minDelayMs = retryAfterMs;
    this.emit(
      retryAfterMs === undefined
        ? { type: "error", code, fatal: false }
        : { type: "error", code, retryAfterMs, fatal: false },
    );
  }

  private onWelcome(gen: number, w: Welcome): void {
    if (this.welcomed) return;
    this.welcomed = true;
    this.cancelConnect?.();
    this.cancelConnect = null;
    this.welcomeInfo = w;
    this.attempts = 0;
    this.downSince = null;
    this.minDelayMs = 0;
    this.setState("open");
    this.emit({ type: "welcome", welcome: w });
    this.schedulePing(gen);
    // Resume every room first, then replay requests that were waiting.
    const rejoin = [...this.rooms].map(([room, token]) => this.rejoin(room, token));
    void Promise.all(rejoin).then(() => {
      if (gen === this.gen && this.welcomed) this.flush();
    });
  }

  private rejoin(room: RoomId, token: ResumeToken): Promise<void> {
    // A rejoin whose reply was lost may have taken the seat (and rotated its token): repeat its id, not a new one.
    let id = this.rejoinIds.get(room);
    if (id === undefined) {
      id = this.newId();
      this.rejoinIds.set(room, id);
    }
    const sent = id;
    return this.request({ t: "join", id, room, resume: token }, false).then(
      (m) => {
        const joined = asJoined(m);
        if (this.rejoinIds.get(room) === sent) this.rejoinIds.delete(room);
        this.rooms.set(joined.room, joined.resume);
        this.emit({ type: "rejoined", joined });
      },
      (e: unknown) => {
        const code = e instanceof RelayRequestError ? e.code : "disconnected";
        if (code === "disconnected" || code === "closed") return; // a new connection retries; close() already reported
        this.rejoinIds.delete(room);
        this.rooms.delete(room);
        this.emit({ type: "room-lost", room, code: code === "timeout" ? "disconnected" : code });
      },
    );
  }

  private isDuplicate(from: PeerId, id: MsgId): boolean {
    const now = this.o.clock.now();
    const horizon = now - DEDUP_WINDOW_SEC * 1000;
    for (const [k, t] of this.seen) {
      if (t >= horizon) break; // insertion order is time order
      this.seen.delete(k);
    }
    const key = `${from}:${id}`;
    if (this.seen.has(key)) return true;
    this.seen.set(key, now);
    return false;
  }

  private schedulePing(gen: number): void {
    this.cancelPing?.();
    this.cancelPing = this.o.clock.setTimer(() => {
      if (gen !== this.gen || !this.welcomed) return;
      this.request({ t: "ping", id: this.newId() }, false).then(
        () => this.schedulePing(gen),
        () => this.lost(gen, "ping timeout"),
      );
    }, PING_INTERVAL_MS);
  }

  // ---- requests -------------------------------------------------------------------------------

  private request(msg: ClientMessage & { id: MsgId }, retain = true): Promise<RelayMessage> {
    if (this.state === "closed") return Promise.reject(new RelayRequestError("closed"));
    return new Promise((resolve, reject) => {
      const p: Pending = { msg, resolve, reject, cancel: null, retain, sent: false };
      this.pending.set(msg.id, p);
      if (this.welcomed) this.transmit(p);
      else if (!retain) this.fail(p, new RelayRequestError("disconnected"));
      else this.arm(p);
    });
  }

  private arm(p: Pending): void {
    p.cancel?.();
    p.cancel = this.o.clock.setTimer(
      () => this.fail(p, new RelayRequestError("timeout")),
      REPLY_TIMEOUT_MS,
    );
  }

  private transmit(p: Pending): void {
    this.arm(p);
    p.sent = true;
    try {
      this.socket?.send(encodeClientMessage(p.msg));
    } catch {
      // The socket is going away; the pending request is replayed or failed by `lost`.
    }
  }

  private flush(): void {
    for (const p of [...this.pending.values()]) if (!p.sent) this.transmit(p);
  }

  private settle(p: Pending, m: RelayMessage): void {
    p.cancel?.();
    this.pending.delete(p.msg.id);
    p.resolve(m);
  }

  private fail(p: Pending, e: RelayRequestError): void {
    p.cancel?.();
    this.pending.delete(p.msg.id);
    p.reject(e);
  }

  // ---- loss, reconnect, shutdown ----------------------------------------------------------------

  private teardownSocket(): void {
    this.cancelConnect?.();
    this.cancelPing?.();
    this.cancelConnect = this.cancelPing = null;
    const s = this.socket;
    this.socket = null;
    this.welcomed = false;
    this.gen++;
    if (s) {
      s.onopen = s.onmessage = s.onclose = s.onerror = null;
      try {
        s.close();
      } catch {
        // already closed
      }
    }
  }

  private lost(gen: number, reason: string): void {
    if (gen !== this.gen || this.state === "closed") return;
    this.teardownSocket();
    for (const p of [...this.pending.values()]) {
      if (!p.retain) this.fail(p, new RelayRequestError("disconnected"));
      else p.sent = false;
    }
    const now = this.o.clock.now();
    this.downSince ??= now;
    const active = this.o.isTransferActive?.() ?? false;
    const giveUp = active
      ? now - this.downSince >= ACTIVE_RECONNECT_MS
      : this.attempts >= RECONNECT_TRIES;
    if (giveUp) {
      this.shutdown(`gave up reconnecting: ${reason}`);
      return;
    }
    const delay = Math.max(backoffDelay(this.attempts, this.o.clock.random()), this.minDelayMs);
    this.attempts++;
    this.setState("reconnecting", reason);
    // Retained requests keep their reply deadline while offline.
    for (const p of this.pending.values()) this.arm(p);
    this.cancelReconnect = this.o.clock.setTimer(() => {
      this.cancelReconnect = null;
      if (this.state === "reconnecting") this.connect();
    }, delay);
  }

  private shutdown(reason: string): void {
    this.teardownSocket();
    this.cancelReconnect?.();
    this.cancelReconnect = null;
    for (const p of [...this.pending.values()]) this.fail(p, new RelayRequestError("closed"));
    for (const room of this.rooms.keys())
      this.emit({ type: "room-lost", room, code: "disconnected" });
    this.rooms.clear();
    this.rejoinIds.clear();
    this.setState("closed", reason);
  }
}

function asAllocated(m: RelayMessage): Allocated {
  if (m.t !== "allocated") throw new RelayRequestError("internal");
  return m;
}

function asJoined(m: RelayMessage): Joined {
  if (m.t !== "joined") throw new RelayRequestError("internal");
  return m;
}
