// Two device sessions with the real crypto build over in-memory signal pipes and links: the handshake on relay
// signals, the move to a direct link (negotiated inside the session), the forwarder fallback asked once per side,
// `no-path` endings, the transfer endpoint closing with the session, and a resume on a new session.
import { createHash, webcrypto } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MemoryTransferStore,
  TransferError,
  memoryLinkPair,
  isInitiator,
  type CompletedTransfer,
  type Link,
  type LinkKind,
  type MemoryLinkPair,
  type Off,
  type SessionClock,
  type TransferStore,
} from "@postapad/protocol";
import type { RtcSignaling } from "../../net/rtc";
import { testCrypto } from "../pairing/test-support";
import { DeviceSession, type DataLinkRefusal, type DeviceSessionEnd } from "./device-session";
import { SIGNAL_LINK_FRAME_MAX, decodeNudge, type SignalPipe } from "./signal-link";

class Clock implements SessionClock {
  t = 1_000_000;
  private order = 0;
  private timers: { at: number; order: number; fn: () => void }[] = [];
  now(): number {
    return this.t;
  }
  setTimer(fn: () => void, ms: number): () => void {
    const timer = { at: this.t + Math.max(0, ms), order: this.order++, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((x) => x !== timer);
    };
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers
        .filter((x) => x.at <= end)
        .sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = due.at;
      due.fn();
    }
    this.t = end;
  }
}

// setImmediate, not setTimeout(0): a timer is clamped to 1 ms (about 15 ms on some Windows hosts), which made a settle loop of thousands of yields time out under load.
const pause = () => new Promise<void>((r) => setImmediate(r));

/** Yields to promises and moves the clock a little until `done()` holds. */
async function settle(
  clock: Clock,
  done: () => boolean,
  steps = 3000,
  stepMs = 250,
): Promise<void> {
  for (let i = 0; i < steps; i++) {
    if (done()) return;
    await pause();
    if (i % 4 === 3) clock.advance(stepMs);
  }
  throw new Error("did not settle");
}

/** Two signal pipes back to back; delivery on a microtask. */
function pipes(): { a: SignalPipe; b: SignalPipe } {
  const ls = { a: new Set<(b: Uint8Array) => void>(), b: new Set<(b: Uint8Array) => void>() };
  const end = (me: "a" | "b"): SignalPipe => ({
    send: (bytes) => {
      const copy = bytes.slice();
      queueMicrotask(() => {
        for (const l of [...ls[me === "a" ? "b" : "a"]]) l(copy);
      });
    },
    onMessage: (l): Off => {
      ls[me].add(l);
      return () => ls[me].delete(l);
    },
  });
  return { a: end("a"), b: end("b") };
}

/** Hands both sides the two ends of one in-memory link per attempt (a stand-in for WebRTC or the forwarder). */
function broker(kind: LinkKind, onPair?: (p: MemoryLinkPair) => void) {
  let pair: MemoryLinkPair | null = null;
  let taken = 0;
  return (side: "a" | "b"): Link => {
    if (!pair || taken === 2) {
      pair = memoryLinkPair({ auto: true, kind });
      onPair?.(pair);
      taken = 0;
    }
    taken++;
    return side === "a" ? pair.a : pair.b;
  };
}

// SubtleCrypto.digest finishes on the libuv thread pool, so under load it lands after any number of event-loop turns
// while the fake clock keeps advancing in settle(). Compute the digest synchronously (it resolves on a microtask)
// so the order of events never depends on machine speed.
const digestSync = (d: Uint8Array): Uint8Array =>
  new Uint8Array(createHash("sha256").update(d).digest());
const sha256 = async (d: Uint8Array) => digestSync(d);
beforeAll(() => {
  vi.spyOn(globalThis.crypto.subtle, "digest").mockImplementation(
    async (_alg, data) =>
      digestSync(
        data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      ).slice().buffer,
  );
});
afterAll(() => vi.restoreAllMocks());

/** A store that stops answering chunk writes after `n` of them (a page that is about to reload). */
function stalling(store: TransferStore, n: number): TransferStore {
  let count = 0;
  return {
    get: (t) => store.get(t),
    put: (r) => store.put(r),
    list: () => store.list(),
    delete: (t) => store.delete(t),
    chunkIndexes: (t) => store.chunkIndexes(t),
    readChunks: (t) => store.readChunks(t),
    putChunk: (t, i, d) =>
      count++ >= n ? new Promise<void>(() => undefined) : store.putChunk(t, i, d),
  };
}

interface Side {
  ds: DeviceSession;
  asked: number;
  offers: number;
  completed: CompletedTransfer[];
  ended: DeviceSessionEnd[];
  refused: DataLinkRefusal[];
}

interface RigOptions {
  direct: "ok" | "fail";
  /** `waits`: every forward open waits (the relay connection is coming back) until its signal is aborted. */
  forward: "none" | "ok" | "waits";
  /** The first this many forward opens of each side fail (the relay connection was cut at that moment). */
  forwardFails?: number;
  /** These forward opens (0-based, per side) fail, the relay connection being gone at that moment. */
  forwardFailAt?: number[];
  /** Wraps each forward link a side opens (to make the relay refuse it later). */
  wrapForward?: (l: Link) => Link;
  /** Answers to "continue through the relay?" for side a and side b. */
  confirm?: [boolean, boolean];
  /** Which side sends: the Noise initiator or the responder. */
  sender: "initiator" | "responder";
  storeB?: TransferStore;
  clock?: Clock;
  keys?: { ka: Uint8Array; kb: Uint8Array };
}

/** Side `a` is the sender. Returns both sides, already started. */
function rig(o: RigOptions) {
  const c = testCrypto();
  const clock = o.clock ?? new Clock();
  let ka: Uint8Array;
  let kb: Uint8Array;
  if (o.keys) ({ ka, kb } = o.keys);
  else {
    ka = c.generatePrivateKey();
    kb = c.generatePrivateKey();
    const aInit = isInitiator(c.publicKey(ka), c.publicKey(kb));
    if (aInit !== (o.sender === "initiator")) [ka, kb] = [kb, ka];
  }
  const pa = c.publicKey(ka);
  const pb = c.publicKey(kb);
  const p = pipes();
  const spy = { nudges: 0, blockB: false, pairs: [] as MemoryLinkPair[] };
  const pa0 = p.a.send.bind(p.a);
  p.a.send = (bytes) => {
    if (decodeNudge(bytes) !== null) spy.nudges++;
    pa0(bytes);
  };
  const pb0 = p.b.send.bind(p.b);
  p.b.send = (bytes) => {
    if (!spy.blockB) pb0(bytes);
  };
  const direct = broker("memory", (pair) => spy.pairs.push(pair));
  const fwdPairs: MemoryLinkPair[] = [];
  const fwd = broker("relay-forward", (pair) => fwdPairs.push(pair));
  const failsLeft = { a: o.forwardFails ?? 0, b: o.forwardFails ?? 0 };
  const opens = { a: 0, b: 0 };
  const waits = { a: [] as AbortSignal[], b: [] as AbortSignal[] };
  const make = (side: "a" | "b"): Side => {
    const s: Side = {
      ds: null as unknown as DeviceSession,
      asked: 0,
      offers: 0,
      completed: [],
      ended: [],
      refused: [],
    };
    s.ds = new DeviceSession({
      crypto: c,
      localPrivate: side === "a" ? ka : kb,
      localPublic: side === "a" ? pa : pb,
      remotePublic: side === "a" ? pb : pa,
      pipe: side === "a" ? p.a : p.b,
      clock,
      randomBytes: (n) => webcrypto.getRandomValues(new Uint8Array(n)),
      openDirect: (signaling: RtcSignaling, initiator: boolean) => {
        if (initiator) signaling.send(Uint8Array.of(1)); // the offer: makes the other side try too
        return o.direct === "ok"
          ? Promise.resolve(direct(side))
          : Promise.reject(new Error("timeout"));
      },
      forward:
        o.forward === "ok"
          ? {
              open: () =>
                failsLeft[side]-- > 0 || (o.forwardFailAt ?? []).includes(opens[side]++)
                  ? Promise.reject(new Error("not connected"))
                  : Promise.resolve(o.wrapForward ? o.wrapForward(fwd(side)) : fwd(side)),
            }
          : o.forward === "waits"
            ? {
                open: (signal) => {
                  waits[side].push(signal);
                  return new Promise<Link>((_, reject) => {
                    signal.addEventListener("abort", () => reject(new Error("cancelled")), {
                      once: true,
                    });
                  });
                },
              }
            : null,
      confirmForward: () => {
        s.asked++;
        return Promise.resolve((o.confirm ?? [true, true])[side === "a" ? 0 : 1]);
      },
      transfer: {
        store: side === "b" ? (o.storeB ?? new MemoryTransferStore()) : new MemoryTransferStore(),
        sha256,
        onOffer: () => {
          s.offers++;
          return true;
        },
        onComplete: (t) => {
          s.completed.push(t);
        },
        haveEvery: 2,
      },
      wantsData: side === "a",
    });
    s.ds.onEnd((r) => s.ended.push(r));
    s.ds.onRefusal((r) => s.refused.push(r));
    return s;
  };
  const a = make("a");
  const b = make("b");
  a.ds.start();
  b.ds.start();
  return { a, b, clock, keys: { ka, kb }, spy, fwdPairs, waits };
}

/** Chunks too big for relay signals, so the bytes can only travel on a direct or forwarded link. */
const BULK_CHUNK = SIGNAL_LINK_FRAME_MAX + 1000;

const content = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 0xff);

describe("device sessions", () => {
  for (const sender of ["initiator", "responder"] as const) {
    it(`moves to a direct link and delivers a bundle verified (sender is the ${sender})`, async () => {
      const { a, b, clock } = rig({ direct: "ok", forward: "none", sender });
      expect(a.ds.initiator).toBe(sender === "initiator");
      const data = content(3 * BULK_CHUNK);
      const out = await a.ds.endpoint.send(data, { name: "notes.zip", chunkSize: BULK_CHUNK });
      await settle(clock, () => b.completed.length === 1);
      await out.done;
      expect([...b.completed[0]!.bytes]).toEqual([...data]);
      expect(b.completed[0]!.name).toBe("notes.zip");
      expect(a.ds.path).toBe("direct");
      expect(b.ds.path).toBe("direct");
      expect(a.asked + b.asked).toBe(0);
      expect(b.offers).toBe(1);
      a.ds.close();
      await settle(clock, () => b.ended.length === 1);
      expect(b.ended).toEqual(["peer-closed"]);
    });
  }

  it("asks each side once and moves to the relay forwarder when no direct link opens", async () => {
    const { a, b, clock } = rig({ direct: "fail", forward: "ok", sender: "initiator" });
    const data = content(2 * BULK_CHUNK);
    await a.ds.endpoint.send(data, { name: "x.zip", chunkSize: BULK_CHUNK });
    await settle(clock, () => b.completed.length === 1);
    expect(a.ds.path).toBe("relayed");
    expect(b.ds.path).toBe("relayed");
    expect(a.asked).toBe(1);
    expect(b.asked).toBe(1);
  });

  it("keeps the session and tries the relay forwarder again when the relay connection is cut while it opens", async () => {
    const { a, b, clock } = rig({
      direct: "fail",
      forward: "ok",
      forwardFails: 2,
      sender: "initiator",
    });
    await a.ds.endpoint.send(content(2 * BULK_CHUNK), { name: "x.zip", chunkSize: BULK_CHUNK });
    await settle(clock, () => b.completed.length === 1);
    expect(a.ended).toEqual([]);
    expect(b.ended).toEqual([]);
    expect(a.ds.path).toBe("relayed");
  });

  it("never gives up on the forwarder because of failed opens, also after a forwarded link that carried the session went silent", async () => {
    const { a, b, clock, fwdPairs } = rig({
      direct: "fail",
      forward: "ok",
      // Three failed opens, one that works, then one more failure after it went silent: never four in a row.
      forwardFailAt: [0, 1, 2, 4],
      sender: "initiator",
    });
    await settle(clock, () => a.ds.path === "relayed" && b.ds.path === "relayed");
    // The forwarded link stops carrying anything without closing (frames vanish while the relay is cut off).
    for (const pair of fwdPairs) pair.flush = () => 0;
    // Nothing arrives for the session's dead-link time: it drops the link and starts over on relay signals.
    clock.advance(31_000);
    expect(a.ds.path).not.toBe("relayed");
    await a.ds.endpoint.send(content(2 * BULK_CHUNK), { name: "x.zip", chunkSize: BULK_CHUNK });
    await settle(clock, () => b.completed.length === 1 || a.ended.length > 0);
    expect(a.ended).toEqual([]);
    expect(b.ended).toEqual([]);
    expect(a.ds.path).toBe("relayed");
  });

  it("keeps trying the forwarder with growing pauses however many handshakes in a row fail (cuts are not a missing path)", async () => {
    const { a, b, clock } = rig({
      direct: "fail",
      forward: "ok",
      forwardFails: 5,
      sender: "initiator",
    });
    await a.ds.endpoint.send(content(2 * BULK_CHUNK), { name: "x.zip", chunkSize: BULK_CHUNK });
    // About 60 s of pauses on the fake clock, taken in 2 s steps (each step yields a few times, which is slow on some
    // hosts; the test timeout is only a ceiling).
    await settle(clock, () => b.completed.length === 1 || a.ended.length > 0, 3000, 2000);
    expect(a.ended).toEqual([]);
    expect(b.ended).toEqual([]);
    expect(a.ds.path).toBe("relayed");
  }, 30_000);

  it("reports unreachable to both sides after a bounded run of failed data links, and keeps the session and retrying", async () => {
    const { a, b, clock } = rig({
      direct: "fail",
      forward: "ok",
      forwardFails: 500,
      sender: "initiator",
    });
    await settle(clock, () => a.refused.length > 0 && b.refused.length > 0, 3000, 2000);
    expect(a.refused).toEqual(["unreachable"]);
    expect(b.refused).toEqual(["unreachable"]);
    // More failures do not report again; the session stays open and the forward question is not asked again.
    for (let i = 0; i < 60; i++) {
      clock.advance(5_000);
      await pause();
    }
    expect(a.refused).toEqual(["unreachable"]);
    expect([a.ended, b.ended]).toEqual([[], []]);
    expect(a.ds.endReason).toBeNull();
    expect(a.asked + b.asked).toBeLessThanOrEqual(2);
    // A retry (a new send on the same session) counts afresh and is told again when it fails again.
    a.ds.wantData();
    await settle(clock, () => a.refused.length === 2 && b.refused.length === 2, 3000, 2000);
    expect(a.refused).toEqual(["unreachable", "unreachable"]);
    expect(a.ds.endReason).toBeNull();
  }, 30_000);

  it("reports the relay's refusal to both sides, tells the peer, and keeps the session open", async () => {
    const hooks: ((reason: string) => void)[] = [];
    const { a, b, clock } = rig({
      direct: "fail",
      forward: "ok",
      sender: "initiator",
      wrapForward: (l) => {
        const closers = new Set<(r: string) => void>();
        hooks.push((r) => {
          for (const f of [...closers]) f(r);
        });
        return {
          ...l,
          kind: l.kind,
          send: (x) => {
            l.send(x);
          },
          onBytes: (f) => l.onBytes(f),
          onClose: (f) => {
            closers.add(f);
            const off = l.onClose(f);
            return () => {
              closers.delete(f);
              off();
            };
          },
          close: () => {
            l.close();
          },
        };
      },
    });
    await settle(clock, () => a.ds.path === "relayed" && b.ds.path === "relayed");
    hooks[0]!("quota-exceeded");
    await settle(clock, () => a.refused.length > 0 && b.refused.length > 0);
    expect(a.refused).toEqual(["quota-exceeded"]);
    expect(b.refused).toEqual(["quota-exceeded"]);
    expect([a.ended, b.ended]).toEqual([[], []]);
    expect([a.ds.endReason, b.ds.endReason]).toEqual([null, null]);
  });

  it("stops a forward open that waits for the relay connection as soon as the session ends", async () => {
    const { a, b, clock, waits } = rig({ direct: "fail", forward: "waits", sender: "initiator" });
    await settle(clock, () => waits.a.length > 0 && waits.b.length > 0);
    expect([...waits.a, ...waits.b].some((s) => s.aborted)).toBe(false);
    a.ds.close();
    expect(waits.a.every((s) => s.aborted)).toBe(true);
    b.ds.close();
    expect(waits.b.every((s) => s.aborted)).toBe(true);
  });

  for (const who of [0, 1] as const) {
    it(`ends with no-path when ${who === 0 ? "the initiator" : "the responder"} says no to the relay`, async () => {
      const confirm: [boolean, boolean] = who === 0 ? [false, true] : [true, false];
      const { a, b, clock } = rig({ direct: "fail", forward: "ok", confirm, sender: "initiator" });
      const out = await a.ds.endpoint.send(content(3000), { name: "x.zip", chunkSize: 1000 });
      await settle(clock, () => a.ended.length === 1 && b.ended.length === 1);
      expect(a.ended).toEqual(["no-path"]);
      expect(b.ended).toEqual(["no-path"]);
      const err = await out.done.then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(TransferError);
      expect((err as TransferError).code).toBe("session-closed");
      expect(b.completed).toEqual([]);
    });
  }

  it("ends with no-path when the relay offers no forwarder, without asking", async () => {
    const { a, b, clock } = rig({ direct: "fail", forward: "none", sender: "responder" });
    await settle(clock, () => a.ended.length === 1 && b.ended.length === 1);
    expect(a.ended).toEqual(["no-path"]);
    expect(b.ended).toEqual(["no-path"]);
    expect(a.asked + b.asked).toBe(0);
  });

  it("closing the session closes its transfer endpoint: a running send fails with session-closed", async () => {
    const stuck = stalling(new MemoryTransferStore(), 2);
    const { a, clock } = rig({ direct: "ok", forward: "none", sender: "initiator", storeB: stuck });
    const out = await a.ds.endpoint.send(content(10_000), { name: "x.zip", chunkSize: 1000 });
    await settle(clock, () => a.ds.path === "direct");
    for (let i = 0; i < 20; i++) await pause();
    a.ds.close();
    const err = await out.done.then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as TransferError).code).toBe("session-closed");
  });

  it("a responder that lost its link asks the other device to open one again (it may have been reloaded)", async () => {
    const { a, b, clock, spy } = rig({ direct: "ok", forward: "none", sender: "responder" });
    await settle(clock, () => a.ds.path === "direct" && b.ds.path === "direct");
    const before = spy.nudges;
    // The other device goes away without a word (no relink from it), and the link breaks.
    spy.blockB = true;
    for (const pair of spy.pairs) pair.a.close();
    await settle(clock, () => spy.nudges >= before + 2, 600);
    expect(a.ended).toEqual([]);
  });

  it("resumes on a new session with the same bytes, without asking the receiver again", async () => {
    const stored = new MemoryTransferStore();
    const clock = new Clock();
    const first = rig({
      direct: "ok",
      forward: "none",
      sender: "initiator",
      storeB: stalling(stored, 3),
      clock,
    });
    const data = content(12_000);
    await first.a.ds.endpoint.send(data, { name: "big.zip", chunkSize: 1000 });
    // Wait until the receiver holds a partial, then "reload" both pages.
    for (let i = 0; i < 400; i++) {
      const recs = await stored.list();
      if (recs.length === 1 && (await stored.chunkIndexes(recs[0]!.tid)).length >= 3) break;
      await pause();
      if (i % 4 === 3) clock.advance(250);
    }
    const [rec] = await stored.list();
    expect(rec?.state).toBe("receiving");
    first.a.ds.close();
    first.b.ds.close();

    const second = rig({
      direct: "ok",
      forward: "none",
      sender: "initiator",
      storeB: stored.reopen(),
      clock,
      keys: first.keys,
    });
    await second.a.ds.endpoint.send(data, { name: "big.zip", chunkSize: 1000 });
    await settle(clock, () => second.b.completed.length === 1);
    expect([...second.b.completed[0]!.bytes]).toEqual([...data]);
    expect(first.b.offers + second.b.offers).toBe(1);
  });
});
