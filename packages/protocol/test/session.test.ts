// End-to-end sessions over memory links with the WebAssembly crypto build: channels, acknowledgements,
// link switching, lossy links, pairing then paired handshakes, restarts and closing.
import { describe, expect, it } from "vitest";
import {
  type LinkKind,
  type MemoryLinkPair,
  PeerSession,
  SessionClosedError,
  isInitiator,
  memoryLinkPair,
  pairedHandshakes,
  pairingHandshakes,
} from "../src";
import { ManualClock, crypto, text, utf8 } from "./session-helpers";

let sidCounter = 0;
const freshSid = (): Uint8Array => {
  sidCounter++;
  const sid = new Uint8Array(16);
  sid[0] = sidCounter & 0xff;
  sid[1] = sidCounter >> 8;
  return sid;
};

function paired() {
  const c = crypto();
  const clock = new ManualClock();
  const ka = c.generatePrivateKey();
  const kb = c.generatePrivateKey();
  const pa = c.publicKey(ka);
  const pb = c.publicKey(kb);
  const aInit = isInitiator(pa, pb);
  const make = (mine: Uint8Array, theirs: Uint8Array, initiator: boolean) =>
    new PeerSession({
      initiator,
      handshake: pairedHandshakes(c, mine, theirs),
      crypto: c,
      clock,
      sessionId: freshSid(),
    });
  const a = make(ka, pb, aInit);
  const b = make(kb, pa, !aInit);
  return { c, clock, ka, kb, pa, pb, a, b, aInit, make: () => make(kb, pa, !aInit) };
}

function connect(a: PeerSession, b: PeerSession, kind: LinkKind = "memory"): MemoryLinkPair {
  const pair = memoryLinkPair({ kind });
  a.attach(pair.a);
  b.attach(pair.b);
  return pair;
}

function settle(...pairs: MemoryLinkPair[]): void {
  for (let i = 0; i < 10000; i++) {
    let n = 0;
    for (const p of pairs) n += p.flush();
    if (n === 0) return;
  }
  throw new Error("links did not settle");
}

/** Collects what a channel delivers as "id:text". */
function inbox(s: PeerSession, channel = "transfer"): string[] {
  const got: string[] = [];
  s.channel(channel).onMessage((m, id) => got.push(`${id}:${text(m)}`));
  return got;
}

/** Deterministic pseudo-random numbers in [0, 1). */
function seeded(seed: number): () => number {
  let x = seed >>> 0;
  return () => {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    return x / 4294967296;
  };
}

describe("PeerSession over memory links", () => {
  it("opens, authenticates the peer and carries messages both ways", async () => {
    const { c, a, b, pa, pb } = paired();
    const atB = inbox(b);
    const atA = inbox(a);
    const link = connect(a, b, "relay-signal");
    settle(link);
    expect(a.state).toBe("open");
    expect(b.state).toBe("open");
    expect(a.path).toBe("relayed");
    expect(a.remoteFingerprint).toBe(c.fingerprint(pb));
    expect(b.remoteFingerprint).toBe(c.fingerprint(pa));
    const sent = a.channel("transfer").send(utf8("안녕하세요"));
    const back = b.channel("transfer").send(utf8("hello"), { id: "reply-1" });
    settle(link);
    await expect(sent).resolves.toBeUndefined();
    await expect(back).resolves.toBeUndefined();
    expect(atB).toEqual(["#0:안녕하세요"]);
    expect(atA).toEqual(["reply-1:hello"]);
  });

  it("keeps messages that arrive before anyone listens", () => {
    const { a, b } = paired();
    a.channel("transfer");
    b.channel("transfer");
    const link = connect(a, b);
    settle(link);
    void a.channel("transfer").send(utf8("early"));
    settle(link);
    const got = inbox(b);
    expect(got).toEqual(["#0:early"]);
  });

  it("sends a repeated id once and resolves both calls together", async () => {
    const { a, b } = paired();
    const atB = inbox(b);
    const link = connect(a, b);
    settle(link);
    const ch = a.channel("transfer");
    const first = ch.send(utf8("x"), { id: "k1" });
    const again = ch.send(utf8("x"), { id: "k1" });
    expect(again).toBe(first);
    settle(link);
    await first;
    await expect(ch.send(utf8("x"), { id: "k1" })).resolves.toBeUndefined();
    settle(link);
    expect(atB).toEqual(["k1:x"]);
  });

  it("switches links without losing or repeating messages", async () => {
    const { a, b } = paired();
    const atB = inbox(b);
    const first = connect(a, b, "relay-signal");
    settle(first);
    const sends: Promise<void>[] = [];
    for (let i = 0; i < 10; i++) sends.push(a.channel("transfer").send(utf8(`m${i}`)));
    first.flush(12); // some frames get through, the rest is lost with the link
    first.cut();
    expect(a.state).toBe("reconnecting");
    expect(b.state).toBe("reconnecting");
    for (let i = 10; i < 15; i++) sends.push(a.channel("transfer").send(utf8(`m${i}`)));
    const second = connect(a, b, "webrtc-dc");
    settle(second);
    expect(a.state).toBe("open");
    expect(a.path).toBe("direct");
    await Promise.all(sends);
    expect(atB).toEqual(Array.from({ length: 15 }, (_, i) => `#${i}:m${i}`));
  });

  it("moves to a newer link and closes the older one", async () => {
    const { a, b } = paired();
    const atB = inbox(b);
    const first = connect(a, b, "relay-signal");
    settle(first);
    const second = connect(a, b, "webrtc-dc");
    settle(first, second);
    expect(first.closed).toBe(true);
    expect(second.closed).toBe(false);
    expect(a.state).toBe("open");
    expect(b.state).toBe("open");
    const done = a.channel("transfer").send(utf8("over the new link"));
    settle(second);
    await done;
    expect(atB).toEqual(["#0:over the new link"]);
  });

  for (const seed of [1, 2, 3, 42, 2026]) {
    it(`delivers everything exactly once in order over a lossy, duplicating, reordering link (seed ${seed})`, async () => {
      const { a, b, clock } = paired();
      const rnd = seeded(seed);
      const atB = inbox(b);
      const atA = inbox(a);
      const link = connect(a, b);
      const n = 40;
      const sends: Promise<void>[] = [];
      for (let i = 0; i < n; i++) {
        sends.push(a.channel("transfer").send(utf8(`a${i}`)));
        sends.push(b.channel("transfer").send(utf8(`b${i}`)));
      }
      for (let round = 0; round < 3000 && (atB.length < n || atA.length < n); round++) {
        const out: typeof link.queue = [];
        for (const f of link.queue.splice(0)) {
          const r = rnd();
          if (r < 0.2) continue;
          out.push(f);
          if (r > 0.9) out.push(f);
        }
        for (let i = out.length - 1; i > 0; i--) {
          const j = Math.floor(rnd() * (i + 1));
          [out[i], out[j]] = [out[j]!, out[i]!];
        }
        link.queue.push(...out);
        link.flush(out.length);
        clock.advance(250);
      }
      for (let i = 0; i < 40; i++) {
        settle(link);
        clock.advance(1000);
      }
      settle(link);
      await Promise.all(sends);
      expect(atB).toEqual(Array.from({ length: n }, (_, i) => `#${i}:a${i}`));
      expect(atA).toEqual(Array.from({ length: n }, (_, i) => `#${i}:b${i}`));
      expect(link.closed).toBe(false);
    });
  }

  it("drops a silent link and resumes on the next one", async () => {
    const { a, b, clock } = paired();
    const atB = inbox(b);
    const first = connect(a, b);
    settle(first);
    const sent = a.channel("transfer").send(utf8("queued"));
    first.queue.length = 0;
    clock.advance(30000, () => (first.queue.length = 0));
    expect(first.closed).toBe(true);
    expect(a.state).toBe("reconnecting");
    expect(b.state).toBe("reconnecting");
    const second = connect(a, b);
    settle(second);
    await sent;
    expect(atB).toEqual(["#0:queued"]);
  });

  it("ends the session when the peer restarted", async () => {
    const { a, b, make } = paired();
    inbox(b);
    const first = connect(a, b);
    settle(first);
    first.cut();
    const pending = a.channel("transfer").send(utf8("lost"));
    const b2 = make();
    inbox(b2);
    const second = connect(a, b2);
    settle(second);
    expect(a.closeReason).toBe("peer-restarted");
    expect(b2.closeReason).toBe("peer-closed");
    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
    await expect(a.channel("transfer").send(utf8("after"))).rejects.toBeInstanceOf(
      SessionClosedError,
    );
  });

  it("tells the peer when closing", async () => {
    const { a, b } = paired();
    inbox(a);
    const link = connect(a, b);
    settle(link);
    const states: string[] = [];
    b.onState((s) => states.push(s));
    const pending = b.channel("transfer").send(utf8("unanswered"));
    a.close();
    settle(link);
    expect(a.state).toBe("closed");
    expect(b.closeReason).toBe("peer-closed");
    expect(states).toEqual(["closed"]);
    expect(link.closed).toBe(true);
    await expect(pending).rejects.toBeInstanceOf(SessionClosedError);
  });

  it("refuses a link whose peer is another device", () => {
    const { c, a, b, ka, aInit } = paired();
    const first = connect(a, b);
    settle(first);
    const other = new PeerSession({
      initiator: !aInit,
      handshake: pairedHandshakes(c, c.generatePrivateKey(), c.publicKey(ka)),
      crypto: c,
      clock: new ManualClock(),
      sessionId: freshSid(),
    });
    const intruder = connect(a, other);
    settle(first, intruder);
    expect(intruder.closed).toBe(true);
    expect(first.closed).toBe(false);
    expect(a.state).toBe("open");
  });
});

describe("PeerSession pairing", () => {
  function pairing(pskA: Uint8Array, pskB: Uint8Array) {
    const c = crypto();
    const clock = new ManualClock();
    const ka = c.generatePrivateKey();
    const kb = c.generatePrivateKey();
    const a = new PeerSession({
      initiator: true,
      handshake: pairingHandshakes(c, ka, pskA),
      crypto: c,
      clock,
      sessionId: freshSid(),
    });
    const b = new PeerSession({
      initiator: false,
      handshake: pairingHandshakes(c, kb, pskB),
      crypto: c,
      clock,
      sessionId: freshSid(),
    });
    return { c, a, b, pa: c.publicKey(ka), pb: c.publicKey(kb) };
  }

  it("pairs with the code's key, then reconnects with the proven device keys", async () => {
    const c = crypto();
    const psk = c.pakePsk(new Uint8Array(32).fill(7));
    const { a, b, pa, pb } = pairing(psk, psk);
    const atB = inbox(b);
    const first = connect(a, b, "relay-signal");
    settle(first);
    expect(a.state).toBe("open");
    expect(Array.from(a.remoteStatic!)).toEqual(Array.from(pb));
    expect(Array.from(b.remoteStatic!)).toEqual(Array.from(pa));
    first.cut();
    const record = a.channel("transfer").send(utf8("device record"));
    const second = connect(a, b, "webrtc-dc");
    settle(second);
    await record;
    expect(atB).toEqual(["#0:device record"]);
  });

  it("fails the handshake when the codes differ", () => {
    const c = crypto();
    const { a, b } = pairing(
      c.pakePsk(new Uint8Array(32).fill(1)),
      c.pakePsk(new Uint8Array(32).fill(2)),
    );
    const link = connect(a, b);
    settle(link);
    expect(link.closed).toBe(true);
    expect(a.state).toBe("connecting");
    expect(b.state).toBe("connecting");
    expect(a.remoteStatic).toBeNull();
  });
});
