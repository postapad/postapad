// L2 resume + L3 channels as a sans-IO state machine: no clock, no timers, no links. The caller feeds
// events with the current time and carries out the actions it returns, in order. Every implementation of
// this state machine runs the scripts in fixtures/session/scenarios.json. Contract: docs/SESSION.md.

import type { SessionState } from "../transport";
import {
  ACK_MAP_BITS,
  CHANNEL_NAME_RE,
  CLOSE_BAD_VERSION,
  CLOSE_NORMAL,
  CLOSE_RESTARTED,
  MESSAGE_ID_RE,
  MESSAGE_MAX,
  SEQ_MAX,
  SESSION_ID_LEN,
  SESSION_WIRE_V,
  type AckEntry,
  type SessionFrame,
  decodeSessionFrame,
  encodeSessionFrame,
} from "./wire";

export interface CoreConfig {
  /** Messages per channel in flight without an acknowledgement (1-64). */
  window: number;
  /** First retransmission timeout; doubles per retry up to `rtoMaxMs`. */
  rtoBaseMs: number;
  rtoMaxMs: number;
  /** A ping goes out when nothing was sent for this long. */
  pingMs: number;
  /** The link is dead when nothing was received for this long. */
  deadMs: number;
}

export const DEFAULT_CORE_CONFIG: Readonly<CoreConfig> = {
  window: 64,
  rtoBaseMs: 1000,
  rtoMaxMs: 16000,
  pingMs: 10000,
  deadMs: 30000,
};

/** Why a session closed. */
export type CloseReason = "closed" | "peer-closed" | "bad-version" | "peer-restarted";

export type CoreAction =
  /** Send these bytes (one L2 frame) on the current link. */
  | { type: "tx"; frame: Uint8Array }
  | { type: "deliver"; channel: string; id: string; payload: Uint8Array }
  /** The peer has delivered the message: its `send` is done. */
  | { type: "acked"; channel: string; id: string }
  | { type: "state"; state: Exclude<SessionState, "closed"> }
  /** The session is over; pending sends fail. Always the last action. */
  | { type: "closed"; reason: CloseReason }
  /** Nothing arrived for `deadMs`: the caller drops the current link. The core is already link-down. */
  | { type: "link-dead" };

/** `new`: queued now. `pending`: the id is already queued and not yet acknowledged. `done`: already acknowledged. */
export interface SendResult {
  id: string;
  status: "new" | "pending" | "done";
}

export type SendErrorCode =
  "closed" | "bad-channel" | "bad-id" | "too-large" | "exhausted" | "too-many-channels";

/** A send the core refuses. The message is the code. */
export class SessionSendError extends Error {
  constructor(readonly code: SendErrorCode) {
    super(code);
    this.name = "SessionSendError";
  }
}

/** Acknowledged app-given ids remembered per channel, so a repeated `send` stays done. */
export const DONE_IDS_MAX = 65536;

/** Most channels one session keeps: a `hello` carries at most 255 acknowledgement entries. */
export const CHANNELS_MAX = 255;

interface OutEntry {
  seq: number;
  id: string;
  auto: boolean;
  payload: Uint8Array;
  sentAt: number | null;
  tries: number;
  sacked: boolean;
}

interface Chan {
  name: string;
  // Sending side.
  nextSeq: number;
  /** The peer's `next`: everything below was delivered. */
  acked: number;
  out: OutEntry[];
  pending: Map<string, number>;
  done: Set<string>;
  doneOrder: string[];
  // Receiving side.
  next: number;
  buffer: Map<number, { id: string; payload: Uint8Array }>;
  rxSeen: boolean;
}

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

export class SessionCore {
  private readonly config: CoreConfig;
  private readonly sid: Uint8Array;
  private readonly channels = new Map<string, Chan>();
  private actions: CoreAction[] = [];
  private st: SessionState = "connecting";
  private link = false;
  private gotPeerHello = false;
  private helloTries = 0;
  private helloAt = 0;
  private lastRx = 0;
  private lastTx = 0;
  private peerSid: Uint8Array | null = null;

  constructor(sid: Uint8Array, config: Partial<CoreConfig> = {}) {
    if (sid.length !== SESSION_ID_LEN) throw new RangeError("session id must be 16 bytes");
    this.sid = sid.slice();
    this.config = { ...DEFAULT_CORE_CONFIG, ...config };
    const w = this.config.window;
    if (!Number.isInteger(w) || w < 1 || w > ACK_MAP_BITS)
      throw new RangeError("window must be 1-64");
  }

  get state(): SessionState {
    return this.st;
  }

  /** Actions produced since the last call, in order. */
  drain(): CoreAction[] {
    const out = this.actions;
    this.actions = [];
    return out;
  }

  /** Accept messages on `channel`. Data for a channel that was never opened is dropped unacknowledged. */
  open(channel: string): void {
    if (!CHANNEL_NAME_RE.test(channel)) throw new SessionSendError("bad-channel");
    this.chan(channel);
  }

  /** Queues a message (opening its channel). Without `id` the message gets the automatic id `#<seq>`. */
  send(channel: string, id: string | undefined, payload: Uint8Array, now: number): SendResult {
    if (this.st === "closed") throw new SessionSendError("closed");
    if (!CHANNEL_NAME_RE.test(channel)) throw new SessionSendError("bad-channel");
    if (id !== undefined && !MESSAGE_ID_RE.test(id)) throw new SessionSendError("bad-id");
    if (payload.length > MESSAGE_MAX) throw new SessionSendError("too-large");
    const c = this.chan(channel);
    if (id !== undefined) {
      if (c.pending.has(id)) return { id, status: "pending" };
      if (c.done.has(id)) return { id, status: "done" };
    }
    if (c.nextSeq > SEQ_MAX) throw new SessionSendError("exhausted");
    const seq = c.nextSeq++;
    const entry: OutEntry = {
      seq,
      id: id ?? `#${seq}`,
      auto: id === undefined,
      payload,
      sentAt: null,
      tries: 0,
      sacked: false,
    };
    c.out.push(entry);
    c.pending.set(entry.id, seq);
    if (this.ready() && seq < c.acked + this.config.window) this.sendData(c, entry, now);
    return { id: entry.id, status: "new" };
  }

  /** A new link is ready to carry frames (any previous link is gone). */
  linkUp(now: number): void {
    if (this.st === "closed") return;
    if (this.st === "open") this.setState("reconnecting");
    this.link = true;
    this.gotPeerHello = false;
    this.helloTries = 0;
    this.lastRx = now;
    this.sendHello(false, now);
    this.helloAt = now + this.rto(0);
  }

  /** The current link is gone. */
  linkDown(): void {
    if (this.st === "closed" || !this.link) return;
    this.link = false;
    this.gotPeerHello = false;
    if (this.st === "open") this.setState("reconnecting");
  }

  /** One decrypted L2 frame from the current link. Frames that do not decode are dropped. */
  receive(bytes: Uint8Array, now: number): void {
    if (this.st === "closed" || !this.link) return;
    let f: SessionFrame;
    try {
      f = decodeSessionFrame(bytes);
    } catch {
      return;
    }
    this.lastRx = now;
    if (f.t === "close") {
      this.finish("peer-closed", null);
    } else if (f.t === "hello") {
      this.onHello(f, now);
    } else if (!this.gotPeerHello) {
      // Until the peer's hello arrives on this link its session is unknown: drop.
    } else if (f.t === "data") {
      this.onData(f, now);
    } else if (f.t === "ack") {
      this.applyAcks(f.acks);
      this.flush(now, false);
    } else if (f.t === "ping") {
      this.tx({ t: "pong" }, now);
    }
  }

  /** Time passed: resend what is due, ping, detect a dead link. */
  tick(now: number): void {
    if (this.st === "closed" || !this.link) return;
    const cfg = this.config;
    if (now - this.lastRx >= cfg.deadMs) {
      this.push({ type: "link-dead" });
      this.linkDown();
      return;
    }
    if (!this.gotPeerHello) {
      if (now >= this.helloAt) {
        this.helloTries++;
        this.sendHello(false, now);
        this.helloAt = now + this.rto(this.helloTries);
      }
      return;
    }
    for (const c of this.channels.values()) {
      for (const e of c.out) {
        if (e.seq >= c.acked + cfg.window) break;
        if (e.sentAt === null || e.sacked || now < e.sentAt + this.rto(e.tries)) continue;
        e.tries++;
        this.sendData(c, e, now);
      }
    }
    if (now - this.lastTx >= cfg.pingMs) this.tx({ t: "ping" }, now);
  }

  /** When `tick` next has something to do; null when nothing is scheduled. */
  nextDeadline(): number | null {
    if (this.st === "closed" || !this.link) return null;
    let d = this.lastRx + this.config.deadMs;
    if (!this.gotPeerHello) return Math.min(d, this.helloAt);
    for (const c of this.channels.values()) {
      for (const e of c.out) {
        if (e.seq >= c.acked + this.config.window) break;
        if (e.sentAt !== null && !e.sacked) d = Math.min(d, e.sentAt + this.rto(e.tries));
      }
    }
    return Math.min(d, this.lastTx + this.config.pingMs);
  }

  /** Ends the session; the peer is told when a link is up. */
  close(): void {
    if (this.st === "closed") return;
    this.finish("closed", CLOSE_NORMAL);
  }

  private ready(): boolean {
    return this.link && this.gotPeerHello && this.st !== "closed";
  }

  private rto(tries: number): number {
    return Math.min(this.config.rtoMaxMs, this.config.rtoBaseMs * 2 ** Math.min(tries, 30));
  }

  private chan(name: string): Chan {
    let c = this.channels.get(name);
    if (!c) {
      if (this.channels.size >= CHANNELS_MAX) throw new SessionSendError("too-many-channels");
      c = {
        name,
        nextSeq: 0,
        acked: 0,
        out: [],
        pending: new Map(),
        done: new Set(),
        doneOrder: [],
        next: 0,
        buffer: new Map(),
        rxSeen: false,
      };
      this.channels.set(name, c);
    }
    return c;
  }

  private push(a: CoreAction): void {
    this.actions.push(a);
  }

  private setState(state: Exclude<SessionState, "closed">): void {
    if (this.st === state) return;
    this.st = state;
    this.push({ type: "state", state });
  }

  private tx(frame: SessionFrame, now: number): void {
    this.push({ type: "tx", frame: encodeSessionFrame(frame) });
    this.lastTx = now;
  }

  private sendHello(seen: boolean, now: number): void {
    this.tx({ t: "hello", v: SESSION_WIRE_V, seen, sid: this.sid, acks: this.rxState() }, now);
  }

  private sendData(c: Chan, e: OutEntry, now: number): void {
    this.tx(
      { t: "data", channel: c.name, seq: e.seq, id: e.auto ? "" : e.id, payload: e.payload },
      now,
    );
    e.sentAt = now;
  }

  private ackEntry(c: Chan): AckEntry {
    return { channel: c.name, next: c.next, have: [...c.buffer.keys()].sort((a, b) => a - b) };
  }

  private rxState(): AckEntry[] {
    const out: AckEntry[] = [];
    for (const c of this.channels.values()) if (c.rxSeen) out.push(this.ackEntry(c));
    return out;
  }

  private onHello(h: Extract<SessionFrame, { t: "hello" }>, now: number): void {
    if (h.v !== SESSION_WIRE_V) {
      this.finish("bad-version", CLOSE_BAD_VERSION);
      return;
    }
    if (this.peerSid && !bytesEqual(this.peerSid, h.sid)) {
      this.finish("peer-restarted", CLOSE_RESTARTED);
      return;
    }
    this.peerSid = h.sid.slice();
    const first = !this.gotPeerHello;
    this.gotPeerHello = true;
    this.applyAcks(h.acks);
    if (!h.seen) this.sendHello(true, now);
    if (first) this.setState("open");
    this.flush(now, first);
  }

  private onData(d: Extract<SessionFrame, { t: "data" }>, now: number): void {
    const c = this.channels.get(d.channel);
    if (!c || d.seq > SEQ_MAX) return;
    if (d.seq < c.next) {
      this.tx({ t: "ack", acks: [this.ackEntry(c)] }, now);
      return;
    }
    if (d.seq > c.next + ACK_MAP_BITS) return;
    c.rxSeen = true;
    const id = d.id === "" ? `#${d.seq}` : d.id;
    if (d.seq === c.next) {
      this.push({ type: "deliver", channel: c.name, id, payload: d.payload });
      c.next++;
      for (let b = c.buffer.get(c.next); b; b = c.buffer.get(c.next)) {
        c.buffer.delete(c.next);
        this.push({ type: "deliver", channel: c.name, id: b.id, payload: b.payload });
        c.next++;
      }
    } else if (!c.buffer.has(d.seq)) {
      c.buffer.set(d.seq, { id, payload: d.payload });
    }
    this.tx({ t: "ack", acks: [this.ackEntry(c)] }, now);
  }

  private applyAcks(entries: AckEntry[]): void {
    for (const a of entries) {
      const c = this.channels.get(a.channel);
      if (!c || a.next > c.nextSeq) continue;
      while (c.out.length > 0 && c.out[0]!.seq < a.next) {
        const e = c.out.shift()!;
        c.pending.delete(e.id);
        if (!e.auto) this.remember(c, e.id);
        this.push({ type: "acked", channel: c.name, id: e.id });
      }
      if (a.next > c.acked) c.acked = a.next;
      if (a.have.length > 0) {
        const have = new Set(a.have);
        for (const e of c.out) if (have.has(e.seq)) e.sacked = true;
      }
    }
  }

  private remember(c: Chan, id: string): void {
    c.done.add(id);
    c.doneOrder.push(id);
    if (c.doneOrder.length > DONE_IDS_MAX) c.done.delete(c.doneOrder.shift()!);
  }

  /** Sends what the window allows: `all` resends everything not known received (new link), else only unsent. */
  private flush(now: number, all: boolean): void {
    if (!this.ready()) return;
    for (const c of this.channels.values()) {
      for (const e of c.out) {
        if (e.seq >= c.acked + this.config.window) break;
        if (e.sacked || (!all && e.sentAt !== null)) continue;
        e.tries = 0;
        this.sendData(c, e, now);
      }
    }
  }

  private finish(reason: CloseReason, code: number | null): void {
    if (this.link && code !== null) this.tx({ t: "close", code }, this.lastTx);
    this.st = "closed";
    this.link = false;
    this.push({ type: "closed", reason });
  }
}
