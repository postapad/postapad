import { afterEach, describe, expect, it } from "vitest";
import {
  CHUNK_CHARS,
  CLOSE_RESTART,
  FLUSH_MS,
  IP_HEADER,
  RelayDOBase,
  STATE_KEY,
  originAllowed,
} from "../src/relay-do.js";
import { FakeHost, FakePlatform, FakeSocket } from "./fakes.js";

afterEach(() => {
  FakeHost.pad = 0;
});

function make(p: FakePlatform) {
  const deps = p.deps((_c, _t, snap) => new FakeHost(snap, p));
  return new RelayDOBase(p.state(), {}, deps);
}

function upgrade(ip = "203.0.113.5") {
  return new Request("https://relay.invalid/", {
    headers: { Upgrade: "websocket", [IP_HEADER]: ip },
  });
}

describe("relay Durable Object shim", () => {
  it("answers a non-WebSocket request with 426 and touches nothing", async () => {
    const p = new FakePlatform();
    const o = make(p);
    const r = await o.fetch(new Request("https://relay.invalid/"));
    expect(r.status).toBe(426);
    expect(p.log).toEqual([]);
    expect(p.timers).toEqual([]);
  });

  it("keeps the connection id in the attachment and saves the state later, not per frame", async () => {
    const p = new FakePlatform();
    const o = make(p);
    await o.fetch(upgrade());
    const ws = p.sockets[0]!;
    // The connection id, its opening time and its coarse activity mark (16 KiB limit).
    expect(ws.deserializeAttachment()).toEqual({ c: 1, o: p.now, s: 1_000_000 });
    expect(JSON.stringify(ws.deserializeAttachment()).length).toBeLessThan(64);
    // Nothing is written by the event itself; one save is armed.
    expect(p.data.has(STATE_KEY)).toBe(false);
    expect(p.timers.map((t) => t.ms)).toEqual([FLUSH_MS]);

    await o.webSocketMessage(ws, "hi");
    expect(ws.sent).toEqual(["echo:hi"]);
    expect(p.timers).toHaveLength(1); // still the one save

    await p.runTimers();
    expect(p.data.get(STATE_KEY)).toBe(1);
    expect(typeof p.data.get(`${STATE_KEY}:0`)).toBe("string");
  });

  it("writes nothing when only clocks moved (a ping every 20 s costs no stored rows)", async () => {
    const p = new FakePlatform();
    const o = make(p);
    await o.fetch(upgrade());
    const ws = p.sockets[0]!;
    await p.runTimers();
    p.log.length = 0;
    for (let i = 0; i < 20; i++) {
      p.now += 20_000;
      await o.webSocketMessage(ws, "ping");
      await p.runTimers();
    }
    expect(p.log.filter((l) => l.startsWith("put:") || l.startsWith("delete:"))).toEqual([]);
  });

  it("moves the activity mark in the attachment at most once per step, never in storage", async () => {
    const p = new FakePlatform();
    const o = make(p);
    await o.fetch(upgrade());
    const ws = p.sockets[0]!;
    await p.runTimers();
    p.log.length = 0;
    let writes = 0;
    const set = ws.serializeAttachment.bind(ws);
    ws.serializeAttachment = (v) => {
      writes++;
      set(v);
    };
    for (let i = 0; i < 10; i++) {
      p.now += 1_000;
      await o.webSocketMessage(ws, "x");
    }
    // Ten frames over ten seconds cross one mark step.
    expect(writes).toBe(1);
    expect(ws.deserializeAttachment()).toEqual({ c: 1, o: 1_000_000, s: 1_010_000 });
    await p.runTimers();
    expect(p.log.filter((l) => l.startsWith("put:") || l.startsWith("delete:"))).toEqual([]);
  });

  it("closes a silent client after the idle limit although every wake comes from the other one", async () => {
    const p = new FakePlatform();
    let o = make(p);
    await o.fetch(upgrade());
    await o.fetch(upgrade("198.51.100.9"));
    await p.runTimers();
    const [a, b] = p.sockets as [FakeSocket, FakeSocket];
    // b's network died silently. The object sleeps between a's pings; each ping is a fresh instance.
    for (let i = 0; i < 3; i++) {
      p.now += 20_000;
      o = make(p);
      await o.webSocketMessage(a, "ping");
      await p.runTimers();
    }
    expect(b.closed).toBeNull();
    // The alarm wakes the object once more: b's clock ran on from its mark, not from the wakes.
    p.now += 20_000;
    o = make(p);
    await o.alarm();
    expect(b.closed?.code).toBe(1000);
    expect(a.closed).toBeNull();
  });

  it("writes only the chunks that changed and deletes chunks that are no longer needed", async () => {
    const p = new FakePlatform();
    FakeHost.pad = CHUNK_CHARS * 2 + 10; // three chunks
    const o = make(p);
    await o.fetch(upgrade());
    await p.runTimers();
    expect(p.data.get(STATE_KEY)).toBe(3);
    p.log.length = 0;
    await o.fetch(upgrade("198.51.100.9")); // a second connection: only the tail of the text moves
    await p.runTimers();
    const puts = p.log.filter((l) => l.startsWith("put:"));
    expect(puts.length).toBeLessThan(3);
    expect(puts).not.toContain(`put:${STATE_KEY}:0`);

    // A smaller state drops the surplus chunks.
    FakeHost.pad = 5;
    const o2 = make(p);
    await o2.fetch(upgrade("192.0.2.1"));
    await p.runTimers();
    expect(p.data.get(STATE_KEY)).toBe(1);
    expect(p.data.has(`${STATE_KEY}:2`)).toBe(false);
  });

  it("restores after hibernation: a new instance continues with the same connection ids", async () => {
    const p = new FakePlatform();
    const first = make(p);
    await first.fetch(upgrade());
    await p.runTimers();
    const ws = p.sockets[0]!;
    const woke = make(p); // constructor reruns on wake; memory is gone
    await woke.webSocketMessage(ws, "again");
    expect(ws.sent).toEqual(["echo:again"]);
    await woke.fetch(upgrade());
    const second = p.sockets[1]!.deserializeAttachment() as { c: number };
    expect(second.c).toBeGreaterThan(1);
  });

  it("on wake closes sockets the saved state does not know and forgets connections without a socket", async () => {
    const p = new FakePlatform();
    const first = make(p);
    await first.fetch(upgrade());
    await first.fetch(upgrade("198.51.100.9"));
    await p.runTimers();
    const [a, b] = p.sockets as [FakeSocket, FakeSocket];
    // b went away while the object slept; c connected after the last save and was lost with it.
    b.closed = { code: 1006 };
    const c = new FakeSocket();
    c.serializeAttachment({ c: 99 });
    p.sockets.push(c);
    const woke = make(p);
    await woke.webSocketMessage(a, "x");
    expect(c.closed?.code).toBe(CLOSE_RESTART);
    expect(a.closed).toBeNull();
    // The core no longer knows b: the next save holds only a.
    await p.runTimers();
    const saved = JSON.parse(p.data.get(`${STATE_KEY}:0`) as string) as { conns: number[] };
    expect(saved.conns).toEqual([1]);
  });

  it("leaves the alarm alone per frame and sets the next one when it fires", async () => {
    const p = new FakePlatform();
    const o = make(p);
    await o.fetch(upgrade());
    const first = p.now + 60_000;
    expect(p.alarm).toBe(first);
    const ws = p.sockets[0]!;
    p.log.length = 0;
    for (let i = 0; i < 5; i++) {
      p.now += 10_000;
      await o.webSocketMessage(ws, "ping");
    }
    expect(p.log.filter((l) => l.startsWith("setAlarm"))).toEqual([]);
    expect(p.alarm).toBe(first);
    // The alarm fires (the platform clears it); the connection is still alive, so a later one is set.
    p.alarm = null;
    p.now = first;
    await o.alarm();
    expect(ws.closed).toBeNull();
    expect(p.alarm).toBe(p.now - 10_000 + 60_000);
    // A new connection's deadline is later than the stored alarm, so the alarm stays.
    const before = p.alarm;
    p.now += 5_000;
    await o.fetch(upgrade("198.51.100.9"));
    expect(p.alarm).toBe(before);
  });

  it("runs time limits from the alarm and closes sockets the core closes", async () => {
    const p = new FakePlatform();
    const o = make(p);
    await o.fetch(upgrade());
    const ws = p.sockets[0]!;
    p.now += 60_000;
    p.alarm = null;
    await o.alarm();
    expect(ws.closed?.code).toBe(1000);
  });

  it("sends binary frames as bytes and closes on the core's request", async () => {
    const p = new FakePlatform();
    const o = make(p);
    await o.fetch(upgrade());
    const ws = p.sockets[0]!;
    await o.webSocketMessage(ws, new Uint8Array([1, 2, 3]).buffer);
    expect(ws.sent[0]).toEqual(new Uint8Array([1, 2, 3]));
    await o.webSocketMessage(ws, "bye");
    expect(ws.closed?.code).toBe(1000);
  });

  it("closes a socket without an attachment instead of guessing", async () => {
    const p = new FakePlatform();
    const o = make(p);
    const stray = new FakeSocket();
    await o.webSocketMessage(stray, "x");
    expect(stray.closed?.code).toBe(1011);
  });

  it("fails loudly when the stored state cannot be used or is incomplete", async () => {
    const p = new FakePlatform();
    p.data.set(STATE_KEY, 1);
    p.data.set(`${STATE_KEY}:0`, "garbage");
    const deps = p.deps(() => {
      throw new Error("stored relay state is not readable");
    });
    await expect(new RelayDOBase(p.state(), {}, deps).fetch(upgrade())).rejects.toBeDefined();

    const q = new FakePlatform();
    q.data.set(STATE_KEY, 2);
    q.data.set(`${STATE_KEY}:0`, "{}");
    await expect(make(q).fetch(upgrade())).rejects.toThrow(/incomplete/);
  });

  it("keeps working when a save fails, and tries again at the next change", async () => {
    const p = new FakePlatform();
    const o = make(p);
    await o.fetch(upgrade());
    const put = p.storage.put;
    let fail = true;
    p.storage.put = async (e) => {
      if (fail) throw new Error("storage busy");
      await put(e);
    };
    await p.runTimers();
    expect(p.data.has(STATE_KEY)).toBe(false);
    fail = false;
    await p.runTimers(); // the failed save armed a new one
    expect(p.data.get(STATE_KEY)).toBe(1);
  });
});

describe("origin allowlist", () => {
  it("lets everything through when none is configured", () => {
    expect(originAllowed("https://evil.example", undefined)).toBe(true);
    expect(originAllowed("https://evil.example", " , ")).toBe(true);
  });
  it("accepts listed origins and requests without an Origin header, and refuses the rest", () => {
    const list = "https://app.example, https://other.example";
    expect(originAllowed("https://other.example", list)).toBe(true);
    expect(originAllowed(null, list)).toBe(true);
    expect(originAllowed("https://evil.example", list)).toBe(false);
    expect(originAllowed("https://app.example.evil.example", list)).toBe(false);
  });
});
