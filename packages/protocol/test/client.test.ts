import { describe, expect, it } from "vitest";
import {
  ACTIVE_RECONNECT_MS,
  BACKOFF_CAP_MS,
  CONNECT_TIMEOUT_MS,
  PING_INTERVAL_MS,
  REPLY_TIMEOUT_MS,
  RelayClient,
  RelayRequestError,
  backoffDelay,
  decodeClientMessage,
  encodeRelayMessage,
  type ClientMessage,
  type RelayClock,
  type RelayEvent,
  type RelayMessage,
  type RelaySocket,
} from "../src/index";

const ROOM = "nameplate:42";
const TOKEN_A = "AAAAAAAAAAAAAAAAAAAAAA";
// 16 bytes in canonical base64url: the last of 22 characters carries 2 data bits, so it is A, Q, g or w.
const TOKEN_B = "BBBBBBBBBBBBBBBBBBBBBA";
const TOKEN_C = "CCCCCCCCCCCCCCCCCCCCCA";

class FakeSocket implements RelaySocket {
  binaryType = "blob";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  sent: (string | Uint8Array)[] = [];
  closed = false;
  send(d: string | Uint8Array): void {
    this.sent.push(d);
  }
  close(): void {
    this.closed = true;
  }
  /** Client messages sent so far, decoded. */
  msgs(): ClientMessage[] {
    return this.sent.filter((s): s is string => typeof s === "string").map(decodeClientMessage);
  }
  open(): void {
    this.onopen?.();
  }
  recv(m: RelayMessage): void {
    this.onmessage?.({ data: encodeRelayMessage(m) });
  }
  drop(reason = "gone"): void {
    this.onclose?.({ code: 1006, reason });
  }
}

class FakeClock implements RelayClock {
  t = 1_700_000_000_000;
  seq = 0;
  jitter = 0.5;
  timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.t;
  }
  setTimer(fn: () => void, ms: number): () => void {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + ms, fn });
    return () => void this.timers.delete(id);
  }
  random(): number {
    return this.jitter;
  }
  randomBytes(n: number): Uint8Array {
    const b = new Uint8Array(n);
    b[n - 1] = ++this.seq % 256;
    b[n - 2] = Math.floor(this.seq / 256);
    return b;
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
    }
    this.t = end;
  }
}

const welcome = (peerId = 1): RelayMessage => ({
  t: "welcome",
  v: 1,
  session: "s1",
  peerId,
  limits: {
    signalBody: 16384,
    forwardPayload: 0,
    roomCapacity: 2,
    msgRate: 20,
    msgBurst: 60,
    idleSec: 60,
    resumeSec: 60,
  },
  ice: [],
  forward: false,
  minClientV: 1,
});

function setup(opts: { authToken?: string; active?: () => boolean } = {}) {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const urls: string[] = [];
  const events: RelayEvent[] = [];
  const client = new RelayClient({
    url: "wss://relay.example.test/ws",
    clientName: "postapad-web/1.0.0",
    ...(opts.authToken ? { authToken: opts.authToken } : {}),
    ...(opts.active ? { isTransferActive: opts.active } : {}),
    createSocket: (url) => {
      urls.push(url);
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
    clock,
  });
  client.on((e) => events.push(e));
  const last = () => sockets[sockets.length - 1]!;
  const connect = () => {
    client.start();
    last().open();
    last().recv(welcome());
  };
  const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));
  return { clock, sockets, urls, events, client, last, connect, flushMicrotasks };
}

async function joinRoom(t: ReturnType<typeof setup>, token = TOKEN_A) {
  const p = t.client.join(ROOM);
  const req = t.last().msgs().at(-1)!;
  if (req.t !== "join") throw new Error("expected join");
  t.last().recv({ t: "joined", re: req.id, room: ROOM, peer: 1, peers: [], resume: token });
  return p;
}

describe("hello and auth", () => {
  it("sends hello first with the token inside the message, never in the URL", () => {
    const t = setup({ authToken: "secret-token-1" });
    t.client.start();
    t.last().open();
    const [hello] = t.last().msgs();
    expect(hello).toEqual({
      t: "hello",
      v: 1,
      client: "postapad-web/1.0.0",
      auth: { token: "secret-token-1" },
    });
    expect(t.urls[0]).not.toContain("secret-token-1");
    expect(t.last().binaryType).toBe("arraybuffer");
  });

  it("omits auth without a token and reports open after welcome", () => {
    const t = setup();
    t.connect();
    expect(t.last().msgs()[0]).toEqual({ t: "hello", v: 1, client: "postapad-web/1.0.0" });
    expect(t.client.currentState).toBe("open");
    expect(t.client.welcome?.peerId).toBe(1);
  });

  it("rejects an invalid token or name up front", () => {
    expect(() => setup({ authToken: "has space" })).toThrow(RangeError);
  });

  it("auth-failed is fatal: closed, no reconnect, pending request fails", async () => {
    const t = setup({ authToken: "wrong" });
    t.client.start();
    const p = t.client.allocate();
    const rejected = p.catch((e: unknown) => e);
    t.last().open();
    t.last().recv({ t: "error", code: "auth-failed" });
    expect(t.client.currentState).toBe("closed");
    expect(t.events).toContainEqual({ type: "error", code: "auth-failed", fatal: true });
    expect(((await rejected) as RelayRequestError).code).toBe("closed");
    t.clock.advance(120_000);
    expect(t.sockets).toHaveLength(1);
  });

  it("auth-required and bad-version are fatal too", () => {
    for (const code of ["auth-required", "bad-version"] as const) {
      const t = setup();
      t.client.start();
      t.last().open();
      t.last().recv({ t: "error", code });
      expect(t.client.currentState).toBe("closed");
    }
  });

  it("gives up when welcome never arrives (connect timeout) and retries", () => {
    const t = setup();
    t.client.start();
    t.clock.advance(CONNECT_TIMEOUT_MS);
    expect(t.sockets[0]!.closed).toBe(true);
    expect(t.client.currentState).toBe("reconnecting");
    t.clock.advance(1_000);
    expect(t.sockets).toHaveLength(2);
  });
});

describe("requests and errors", () => {
  it("allocate resolves from the matching reply", async () => {
    const t = setup();
    t.connect();
    const p = t.client.allocate();
    const req = t.last().msgs().at(-1)!;
    expect(req.t).toBe("allocate");
    t.last().recv({ t: "allocated", re: (req as { id: string }).id, nameplate: "7", ttlSec: 600 });
    await expect(p).resolves.toEqual({
      t: "allocated",
      re: (req as { id: string }).id,
      nameplate: "7",
      ttlSec: 600,
    });
  });

  it("surfaces error codes and retryAfterMs on the failed request", async () => {
    const t = setup();
    t.connect();
    const p = t.client.allocate();
    const req = t.last().msgs().at(-1) as { id: string };
    t.last().recv({ t: "error", re: req.id, code: "rate-limited", retryAfterMs: 2500 });
    await expect(p).rejects.toMatchObject({ code: "rate-limited", retryAfterMs: 2500 });
    expect(t.client.currentState).toBe("open");
    const q = t.client.join(ROOM);
    const jr = t.last().msgs().at(-1) as { id: string };
    t.last().recv({ t: "error", re: jr.id, code: "room-full" });
    await expect(q).rejects.toMatchObject({ code: "room-full" });
  });

  it("a request without a reply times out after the reply timeout", async () => {
    const t = setup();
    t.connect();
    const p = t.client.leave(ROOM).catch((e: unknown) => e);
    t.clock.advance(REPLY_TIMEOUT_MS);
    expect(((await p) as RelayRequestError).code).toBe("timeout");
  });

  it("a connection-level rate-limited error delays the next reconnect by retryAfterMs", () => {
    const t = setup();
    t.connect();
    t.last().recv({ t: "error", code: "rate-limited", retryAfterMs: 20_000 });
    expect(t.events).toContainEqual({
      type: "error",
      code: "rate-limited",
      retryAfterMs: 20_000,
      fatal: false,
    });
    t.last().drop();
    t.clock.advance(19_999);
    expect(t.sockets).toHaveLength(1);
    t.clock.advance(1);
    expect(t.sockets).toHaveLength(2);
  });

  it("pings on the interval and reconnects when the pong is missing", async () => {
    const t = setup();
    t.connect();
    t.clock.advance(PING_INTERVAL_MS);
    const ping = t.last().msgs().at(-1)!;
    expect(ping.t).toBe("ping");
    t.last().recv({ t: "pong", re: (ping as { id: string }).id });
    // The next ping is scheduled when the pong's promise settles.
    await t.flushMicrotasks();
    t.clock.advance(PING_INTERVAL_MS);
    const second = t.last().msgs().at(-1)!;
    expect(second.t).toBe("ping");
    expect((second as { id: string }).id).not.toBe((ping as { id: string }).id);
    t.clock.advance(REPLY_TIMEOUT_MS);
    await t.flushMicrotasks();
    expect(t.client.currentState).toBe("reconnecting");
  });
});

describe("dedup", () => {
  const sig = (id: string): RelayMessage => ({
    t: "signal",
    id,
    room: ROOM,
    from: 2,
    body: "AQID",
  });
  const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

  it("delivers a signal once per (from, id) inside the window and again after it", () => {
    const t = setup();
    t.connect();
    t.last().recv(sig(ID));
    t.last().recv(sig(ID));
    t.last().recv({ ...sig(ID), from: 3 } as RelayMessage);
    expect(t.events.filter((e) => e.type === "signal")).toHaveLength(2);
    t.clock.t += 121_000;
    t.last().recv(sig(ID));
    expect(t.events.filter((e) => e.type === "signal")).toHaveLength(3);
  });

  it("keeps dedup state across a reconnect", async () => {
    const t = setup();
    t.connect();
    t.last().recv(sig(ID));
    t.last().drop();
    t.clock.advance(30_000);
    t.last().open();
    t.last().recv(welcome());
    await t.flushMicrotasks();
    t.last().recv(sig(ID));
    expect(t.events.filter((e) => e.type === "signal")).toHaveLength(1);
  });

  it("new message ids are canonical, unique and time-ordered", async () => {
    const t = setup();
    t.connect();
    void t.client.signal(ROOM, "AQID").catch(() => undefined);
    t.clock.t += 5;
    void t.client.signal(ROOM, "AQID").catch(() => undefined);
    const ids = t
      .last()
      .msgs()
      .filter((m) => m.t === "signal")
      .map((m) => (m as { id: string }).id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]! < ids[1]!).toBe(true);
    t.clock.advance(REPLY_TIMEOUT_MS);
    await t.flushMicrotasks();
  });
});

describe("resume", () => {
  it("rejoins with the latest resume token and stores the fresh one", async () => {
    const t = setup();
    t.connect();
    await joinRoom(t, TOKEN_A);
    t.last().drop();
    t.clock.advance(BACKOFF_CAP_MS);
    const s2 = t.last();
    s2.open();
    s2.recv(welcome());
    const rejoin = s2.msgs().at(-1)!;
    expect(rejoin).toMatchObject({ t: "join", room: ROOM, resume: TOKEN_A });
    s2.recv({
      t: "joined",
      re: (rejoin as { id: string }).id,
      room: ROOM,
      peer: 1,
      peers: [2],
      resume: TOKEN_B,
    });
    await t.flushMicrotasks();
    expect(t.client.joinedRooms.get(ROOM)).toBe(TOKEN_B);
    expect(t.events.some((e) => e.type === "rejoined")).toBe(true);

    // The second drop must resume with the fresh token, not the first one.
    s2.drop();
    t.clock.advance(BACKOFF_CAP_MS);
    const s3 = t.last();
    s3.open();
    s3.recv(welcome());
    expect(s3.msgs().at(-1)).toMatchObject({ t: "join", resume: TOKEN_B });
  });

  it("repeats the id of a rejoin that got no reply, so the relay still knows the seat after rotating its token", async () => {
    const t = setup();
    t.connect();
    await joinRoom(t, TOKEN_A);
    t.last().drop();
    t.clock.advance(BACKOFF_CAP_MS);
    t.last().open();
    t.last().recv(welcome());
    const lost = t.last().msgs().at(-1) as { t: string; id: string; resume?: string };
    expect(lost).toMatchObject({ t: "join", resume: TOKEN_A });
    // The relay took the seat back and rotated the token, but the connection broke before its reply arrived.
    t.last().drop();
    expect(t.client.seatClaim(ROOM)).toEqual({ resume: TOKEN_A, joinId: lost.id });
    t.clock.advance(BACKOFF_CAP_MS);
    t.last().open();
    t.last().recv(welcome());
    const again = t.last().msgs().at(-1) as { t: string; id: string };
    expect(again).toMatchObject({ t: "join", id: lost.id, resume: TOKEN_A });
    t.last().recv({ t: "joined", re: again.id, room: ROOM, peer: 1, peers: [], resume: TOKEN_B });
    await t.flushMicrotasks();
    expect(t.client.seatClaim(ROOM)).toEqual({ resume: TOKEN_B, joinId: null });

    // The next loss starts a new rejoin with a new id.
    t.last().drop();
    t.clock.advance(BACKOFF_CAP_MS);
    t.last().open();
    t.last().recv(welcome());
    const next = t.last().msgs().at(-1) as { t: string; id: string };
    expect(next).toMatchObject({ t: "join", resume: TOKEN_B });
    expect(next.id).not.toBe(lost.id);
  });

  it("reports room-lost when the relay refuses the resume", async () => {
    const t = setup();
    t.connect();
    await joinRoom(t, TOKEN_A);
    t.last().drop();
    t.clock.advance(BACKOFF_CAP_MS);
    t.last().open();
    t.last().recv(welcome());
    const rejoin = t.last().msgs().at(-1) as { id: string };
    t.last().recv({ t: "error", re: rejoin.id, code: "unknown-room" });
    await t.flushMicrotasks();
    expect(t.events).toContainEqual({ type: "room-lost", room: ROOM, code: "unknown-room" });
    expect(t.client.joinedRooms.has(ROOM)).toBe(false);
  });

  it("replays a request that was in flight, with the same id, after the resume", async () => {
    const t = setup();
    t.connect();
    await joinRoom(t, TOKEN_A);
    const p = t.client.signal(ROOM, "AQID");
    const first = t.last().msgs().at(-1) as { id: string };
    t.last().drop();
    t.clock.advance(1_000);
    t.last().open();
    t.last().recv(welcome());
    const rejoin = t.last().msgs().at(-1) as { id: string };
    t.last().recv({
      t: "joined",
      re: rejoin.id,
      room: ROOM,
      peer: 1,
      peers: [],
      resume: TOKEN_C,
    });
    await t.flushMicrotasks();
    const replay = t.last().msgs().at(-1) as { t: string; id: string };
    expect(replay).toMatchObject({ t: "signal", id: first.id });
    t.last().recv({ t: "ack", re: first.id });
    await expect(p).resolves.toBeUndefined();
  });
});

describe("reconnect", () => {
  it("uses exponential backoff with full jitter, capped", () => {
    expect(backoffDelay(0, 0.999)).toBe(499);
    expect(backoffDelay(3, 1 - Number.EPSILON)).toBeLessThan(4000);
    expect(backoffDelay(3, 0)).toBe(0);
    expect(backoffDelay(20, 0.999)).toBeLessThanOrEqual(BACKOFF_CAP_MS);
    expect(backoffDelay(6, 0.5)).toBe(BACKOFF_CAP_MS / 2);
  });

  it("waits the jittered delay, then reconnects; resets the counter on welcome", () => {
    const t = setup();
    t.clock.jitter = 0.5;
    t.connect();
    t.last().drop();
    expect(t.client.currentState).toBe("reconnecting");
    t.clock.advance(249);
    expect(t.sockets).toHaveLength(1);
    t.clock.advance(1);
    expect(t.sockets).toHaveLength(2);
    t.last().open();
    t.last().recv(welcome());
    t.last().drop();
    t.clock.advance(250);
    expect(t.sockets).toHaveLength(3);
  });

  it("gives up after five failed tries when no transfer is active", () => {
    const t = setup();
    t.client.start();
    for (let i = 0; i < 20 && t.client.currentState !== "closed"; i++) {
      t.last().drop();
      t.clock.advance(BACKOFF_CAP_MS);
    }
    expect(t.client.currentState).toBe("closed");
    expect(t.sockets).toHaveLength(6);
    expect(t.events.at(-1)).toMatchObject({ type: "state", state: "closed" });
  });

  it("keeps trying while a transfer is active, for up to ten minutes", () => {
    const t = setup({ active: () => true });
    t.client.start();
    for (let i = 0; i < 12; i++) {
      t.last().drop();
      t.clock.advance(BACKOFF_CAP_MS);
    }
    expect(t.client.currentState).toBe("reconnecting");
    expect(t.sockets.length).toBeGreaterThan(6);
    t.clock.advance(ACTIVE_RECONNECT_MS);
    t.last().drop();
    expect(t.client.currentState).toBe("closed");
  });

  it("close() is final: no reconnect, requests fail", async () => {
    const t = setup();
    t.connect();
    const p = t.client.allocate().catch((e: unknown) => e);
    t.client.close();
    expect(((await p) as RelayRequestError).code).toBe("closed");
    t.clock.advance(120_000);
    expect(t.sockets).toHaveLength(1);
    await expect(t.client.allocate()).rejects.toMatchObject({ code: "closed" });
  });

  it("ignores events from a stale socket", () => {
    const t = setup();
    t.connect();
    const old = t.last();
    old.drop();
    t.clock.advance(BACKOFF_CAP_MS);
    const before = t.events.length;
    old.recv({ t: "error", code: "auth-failed" });
    expect(t.events.length).toBe(before + 0);
    expect(t.client.currentState).not.toBe("closed");
  });
});
