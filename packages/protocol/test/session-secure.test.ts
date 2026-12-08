// L1 over a memory link with the committed WebAssembly crypto build. The handshake and frame vectors of
// fixtures/crypto/ (noise.json, frames.json) are replayed through the L1 envelope: reordered frames
// open, replayed, stale, damaged and wrong-key frames are dropped, and a lossy link still handshakes.
import { describe, expect, it } from "vitest";
import {
  EARLY_FRAMES_MAX,
  type NoiseHandshake,
  SecureLink,
  envelopeFrame,
  envelopeHandshake,
  memoryLinkPair,
} from "../src/session";
import { ManualClock, bytes, crypto, fixture, hex, text, utf8 } from "./session-helpers";

interface Party {
  private: string;
  ephemeral: string;
  remotePublic?: string;
  psk?: string;
}
interface HandshakeVector {
  name: string;
  initiator: Party;
  responder: Party;
  initiatorRemoteStatic: string;
  responderRemoteStatic: string;
  steps: { writer: "initiator" | "responder"; message: string }[];
}
interface OpenScenario {
  name: string;
  handshake: string;
  receiver: "initiator" | "responder";
  steps: { frame?: string; zeros?: number; plaintext?: string; error?: string }[];
}

const noise = fixture("crypto/noise.json") as { handshakes: HandshakeVector[] };
const frames = fixture("crypto/frames.json") as { open: OpenScenario[] };

function vector(name: string): HandshakeVector {
  const v = noise.handshakes.find((h) => h.name === name);
  if (!v) throw new Error(name);
  return v;
}

/** The vector's handshake for one side, with its fixed ephemeral key. */
function fixedHandshake(v: HandshakeVector, role: "initiator" | "responder"): NoiseHandshake {
  const { Handshake } = crypto();
  const p = v[role];
  const initiator = role === "initiator";
  return p.psk
    ? Handshake.pairingWithEphemeralForTests(
        initiator,
        bytes(p.private),
        bytes(p.psk),
        bytes(p.ephemeral),
      )
    : Handshake.sessionWithEphemeralForTests(
        initiator,
        bytes(p.private),
        bytes(p.remotePublic!),
        bytes(p.ephemeral),
      );
}

function secureOn(
  link: ReturnType<typeof memoryLinkPair>["a"],
  hs: NoiseHandshake,
  clock: ManualClock,
) {
  const c = crypto();
  return new SecureLink(link, hs, {
    clock,
    fingerprint: (k) => c.fingerprint(k),
    protocolV: c.sessionVersion(),
  });
}

/** Opens `role`'s side of vector `v` by playing the peer's handshake messages from the vector. */
function openFromVector(v: HandshakeVector, role: "initiator" | "responder") {
  const clock = new ManualClock();
  const pair = memoryLinkPair();
  const secure = secureOn(pair.b, fixedHandshake(v, role), clock);
  const got: string[] = [];
  secure.onMessage((p) => got.push(hex(p)));
  secure.start();
  v.steps.forEach((s, i) => {
    if (s.writer === role) {
      // Our message: the link sent exactly the vector's bytes in an envelope.
      const sent = pair.queue.shift();
      expect(sent?.from).toBe("b");
      expect(hex(sent!.bytes)).toBe(hex(envelopeHandshake(i, bytes(s.message))));
    } else {
      pair.a.send(envelopeHandshake(i, bytes(s.message)));
      pair.flush(1);
    }
  });
  // The side that read the last message is open; the side that wrote it waits for a frame from the peer.
  const lastIsMine = v.steps[v.steps.length - 1]!.writer === role;
  expect(secure.state).toBe(lastIsMine ? "handshaking" : "open");
  expect(hex(secure.remoteStatic!)).toBe(
    role === "initiator" ? v.initiatorRemoteStatic : v.responderRemoteStatic,
  );
  return { pair, secure, got, clock };
}

describe("L1 against the crypto vectors", () => {
  for (const sc of frames.open) {
    it(`frames/${sc.name}: opens what the vectors open, once, in arrival order`, () => {
      const { pair, got } = openFromVector(vector(sc.handshake), sc.receiver);
      const want: string[] = [];
      for (const st of sc.steps) {
        const frame = st.frame !== undefined ? bytes(st.frame) : new Uint8Array(st.zeros ?? 0);
        pair.a.send(envelopeFrame(frame));
        if (st.plaintext !== undefined) want.push(st.plaintext);
      }
      pair.flush();
      expect(got).toEqual(want);
    });
  }

  it("seals the vector frames in order", () => {
    const { pair, secure } = openFromVector(vector("session"), "initiator");
    const sc = frames.open.find((s) => s.name === "in-order")!;
    for (const st of sc.steps) secure.send(bytes(st.plaintext!));
    expect(pair.queue.map((f) => hex(f.bytes))).toEqual(
      sc.steps.map((st) => hex(envelopeFrame(bytes(st.frame!)))),
    );
  });

  it("answers a repeated handshake message with the same reply and ignores a changed one", () => {
    const v = vector("session");
    const { pair } = openFromVector(v, "responder");
    pair.a.send(envelopeHandshake(0, bytes(v.steps[0]!.message)));
    pair.flush(1);
    expect(pair.queue.map((f) => hex(f.bytes))).toEqual([
      hex(envelopeHandshake(1, bytes(v.steps[1]!.message))),
    ]);
    pair.queue.length = 0;
    const changed = bytes(v.steps[0]!.message);
    changed[5] = changed[5]! ^ 1;
    pair.a.send(envelopeHandshake(0, changed));
    pair.flush(1);
    expect(pair.queue).toEqual([]);
  });

  it("opens frames that arrived before the handshake finished", () => {
    const v = vector("session");
    const clock = new ManualClock();
    const pair = memoryLinkPair();
    const secure = secureOn(pair.b, fixedHandshake(v, "initiator"), clock);
    const got: string[] = [];
    secure.onMessage((p) => got.push(hex(p)));
    secure.start();
    pair.queue.length = 0;
    const sc = frames.open.find((s) => s.name === "in-order")!;
    // Frames from the responder (receiver initiator) are not in the vectors; use the wrong-direction set.
    const wd = frames.open.find((s) => s.name === "wrong-direction")!;
    const good = wd.steps.filter((s) => s.plaintext !== undefined);
    for (const st of good) pair.a.send(envelopeFrame(bytes(st.frame!)));
    for (let i = 0; i < EARLY_FRAMES_MAX + 2; i++)
      pair.a.send(envelopeFrame(bytes(sc.steps[0]!.frame!)));
    pair.a.send(envelopeHandshake(1, bytes(v.steps[1]!.message)));
    pair.flush();
    expect(secure.state).toBe("open");
    expect(got).toEqual(good.map((s) => s.plaintext));
  });
});

describe("L1 handshakes between two live sides", () => {
  function live() {
    const c = crypto();
    const clock = new ManualClock();
    const ka = c.generatePrivateKey();
    const kb = c.generatePrivateKey();
    const pair = memoryLinkPair();
    const a = secureOn(pair.a, c.Handshake.session(true, ka, c.publicKey(kb)), clock);
    const b = secureOn(pair.b, c.Handshake.session(false, kb, c.publicKey(ka)), clock);
    return { c, clock, pair, a, b, ka, kb };
  }

  it("completes and carries messages both ways; the last writer opens on the first frame", () => {
    const { c, pair, a, b, ka, kb } = live();
    const atB: string[] = [];
    const atA: string[] = [];
    const opened: string[] = [];
    b.onMessage((p) => atB.push(text(p)));
    a.onMessage((p) => atA.push(text(p)));
    a.onOpen(() => opened.push("a"));
    b.onOpen(() => opened.push("b"));
    a.start();
    b.start();
    pair.flush();
    expect(a.state).toBe("open");
    expect(b.state).toBe("handshaking");
    expect(a.remoteFingerprint).toBe(c.fingerprint(c.publicKey(kb)));
    expect(b.remoteFingerprint).toBe(c.fingerprint(c.publicKey(ka)));
    expect(() => b.send(utf8("too early"))).toThrow("not-open");
    a.send(utf8("안녕"));
    pair.flush();
    expect(b.state).toBe("open");
    expect(opened).toEqual(["a", "b"]);
    b.send(utf8("hi"));
    pair.flush();
    expect(atB).toEqual(["안녕"]);
    expect(atA).toEqual(["hi"]);
  });

  it("never opens the pairing initiator when the codes differ", () => {
    const c = crypto();
    const clock = new ManualClock();
    const pair = memoryLinkPair();
    const a = secureOn(
      pair.a,
      c.Handshake.pairing(true, c.generatePrivateKey(), c.pakePsk(new Uint8Array(32).fill(1))),
      clock,
    );
    const b = secureOn(
      pair.b,
      c.Handshake.pairing(false, c.generatePrivateKey(), c.pakePsk(new Uint8Array(32).fill(2))),
      clock,
    );
    const opened: string[] = [];
    const reasons: string[] = [];
    a.onOpen(() => opened.push("a"));
    b.onOpen(() => opened.push("b"));
    b.onClose((r) => reasons.push(r));
    a.start();
    b.start();
    pair.flush();
    expect(opened).toEqual([]);
    expect(reasons[0]).toMatch(/^handshake-failed/);
    expect(a.state).toBe("closed");
    expect(pair.closed).toBe(true);
  });

  it("recovers lost handshake messages by resending", () => {
    const { clock, pair, a, b } = live();
    a.start();
    b.start();
    pair.queue.length = 0; // first message lost
    clock.advance(1000);
    pair.flush(1); // resent message 0 reaches b, b answers
    pair.queue.length = 0; // answer lost
    expect(b.state).toBe("handshaking");
    expect(a.state).toBe("handshaking");
    clock.advance(1000); // a resends message 0; b answers again
    pair.flush();
    expect(a.state).toBe("open");
  });

  it("times out and closes the link", () => {
    const { clock, pair, a } = live();
    const reasons: string[] = [];
    a.onClose((r) => reasons.push(r));
    a.start();
    clock.advance(15000, () => (pair.queue.length = 0));
    expect(a.state).toBe("closed");
    expect(reasons).toEqual(["handshake-timeout"]);
    expect(pair.closed).toBe(true);
  });

  it("fails when the peer is not the expected device", () => {
    const c = crypto();
    const clock = new ManualClock();
    const ka = c.generatePrivateKey();
    const kb = c.generatePrivateKey();
    const kc = c.generatePrivateKey();
    const pair = memoryLinkPair();
    const a = secureOn(pair.a, c.Handshake.session(true, ka, c.publicKey(kb)), clock);
    const impostor = secureOn(pair.b, c.Handshake.session(false, kc, c.publicKey(ka)), clock);
    const reasons: string[] = [];
    impostor.onClose((r) => reasons.push(r));
    a.start();
    impostor.start();
    pair.flush();
    expect(impostor.state).toBe("closed");
    expect(reasons[0]).toMatch(/^handshake-failed/);
    expect(a.state).toBe("closed");
  });

  it("drops replayed and reordered-out-of-window frames from a live peer", () => {
    const { pair, a, b } = live();
    const atB: string[] = [];
    b.onMessage((p) => atB.push(text(p)));
    a.start();
    b.start();
    pair.flush();
    for (let i = 0; i < 3; i++) a.send(utf8(`m${i}`));
    const sent = pair.queue.splice(0);
    pair.queue.push(sent[2]!, sent[0]!, sent[0]!, sent[1]!, sent[2]!);
    pair.flush();
    expect(atB).toEqual(["m2", "m0", "m1"]);
    expect(b.dropped).toBe(2);
  });
});
