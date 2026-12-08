import { describe, expect, it, vi } from "vitest";
import type { IceServer } from "@postapad/protocol";
import {
  RtcLinkError,
  decodeSignal,
  openRtcLink,
  toRtcIceServers,
  type RtcSignaling,
  type RtcTimers,
} from "./rtc";

// A tiny fake of the browser's peer connection: two fakes are wired to each other through the signalling pipe the
// way the real ones would be, and the data channel opens when both descriptions are set.
class FakeChannel {
  label: string;
  readyState = "connecting";
  bufferedAmount = 0;
  binaryType = "blob";
  sent: Uint8Array[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  other: FakeChannel | null = null;
  constructor(label: string) {
    this.label = label;
  }
  send(b: Uint8Array) {
    this.sent.push(b);
    this.other?.onmessage?.({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) });
  }
  open() {
    this.readyState = "open";
    this.onopen?.();
  }
  close() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
  }
}

class FakePeer {
  config: RTCConfiguration;
  connectionState = "new";
  onicecandidate: ((e: { candidate: { toJSON(): RTCIceCandidateInit } | null }) => void) | null =
    null;
  ondatachannel: ((e: { channel: FakeChannel }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  channel: FakeChannel | null = null;
  remote: string | null = null;
  added: RTCIceCandidateInit[] = [];
  closedCount = 0;
  constructor(config: RTCConfiguration) {
    this.config = config;
  }
  createDataChannel(label: string) {
    this.channel = new FakeChannel(label);
    return this.channel;
  }
  createOffer() {
    return Promise.resolve({ type: "offer" as const, sdp: "v=0 offer" });
  }
  createAnswer() {
    return Promise.resolve({ type: "answer" as const, sdp: "v=0 answer" });
  }
  setLocalDescription() {
    return Promise.resolve();
  }
  setRemoteDescription(d: { sdp?: string }) {
    this.remote = d.sdp ?? "";
    return Promise.resolve();
  }
  addIceCandidate(c: RTCIceCandidateInit) {
    this.added.push(c);
    return Promise.resolve();
  }
  close() {
    this.closedCount++;
    this.connectionState = "closed";
  }
  emitCandidate(c: RTCIceCandidateInit) {
    this.onicecandidate?.({ candidate: { toJSON: () => c } });
  }
}
const asPeer = (p: FakePeer) => p as unknown as RTCPeerConnection;

function pipe(): { a: RtcSignaling; b: RtcSignaling; log: Uint8Array[] } {
  const log: Uint8Array[] = [];
  const ls = { a: new Set<(m: Uint8Array) => void>(), b: new Set<(m: Uint8Array) => void>() };
  const side = (me: "a" | "b", to: "a" | "b"): RtcSignaling => ({
    send(m) {
      log.push(m);
      // Delivered on a later turn, like a network.
      void Promise.resolve().then(() => ls[to].forEach((l) => l(m)));
    },
    onMessage(l) {
      ls[me].add(l);
      return () => ls[me].delete(l);
    },
  });
  return { a: side("a", "b"), b: side("b", "a"), log };
}

class ManualTimers implements RtcTimers {
  fns = new Map<number, () => void>();
  n = 0;
  set(fn: () => void) {
    this.fns.set(++this.n, fn);
    return this.n;
  }
  clear(h: unknown) {
    this.fns.delete(h as number);
  }
  fireAll() {
    const all = [...this.fns.values()];
    this.fns.clear();
    all.forEach((f) => f());
  }
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

describe("ice servers", () => {
  it("passes the relay's list through and adds nothing", () => {
    const ice: IceServer[] = [
      { urls: ["stun:stun.example:3478"] },
      { urls: ["turn:turn.example:3478"], username: "u", credential: "c" },
    ];
    expect(toRtcIceServers(ice)).toEqual(ice);
    expect(toRtcIceServers([])).toEqual([]);
  });

  it("uses an empty server list when the relay sent none", async () => {
    const peers: FakePeer[] = [];
    const s = pipe();
    void openRtcLink({
      iceServers: [],
      initiator: true,
      signaling: s.a,
      createPeer: (c) => {
        const p = new FakePeer(c);
        peers.push(p);
        return asPeer(p);
      },
      timers: new ManualTimers(),
    }).catch(() => undefined);
    expect(peers[0]!.config.iceServers).toEqual([]);
  });
});

describe("signal messages", () => {
  const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
  it("accepts the known shapes and rejects the rest", () => {
    expect(decodeSignal(enc({ t: "offer", sdp: "x" }))).toEqual({ t: "offer", sdp: "x" });
    expect(decodeSignal(enc({ t: "ice-end" }))).toEqual({ t: "ice-end" });
    expect(
      decodeSignal(enc({ t: "ice", c: { candidate: "c", sdpMid: "0", sdpMLineIndex: 0 } })),
    ).toEqual({
      t: "ice",
      c: { candidate: "c", sdpMid: "0", sdpMLineIndex: 0 },
    });
    expect(decodeSignal(enc({ t: "offer" }))).toBeNull();
    expect(decodeSignal(enc({ t: "ice", c: {} }))).toBeNull();
    expect(decodeSignal(enc({ t: "other" }))).toBeNull();
    expect(decodeSignal(enc(5))).toBeNull();
    expect(decodeSignal(new Uint8Array([0xff, 0xfe]))).toBeNull();
    expect(decodeSignal(new Uint8Array(0))).toBeNull();
    expect(decodeSignal(new Uint8Array(16001))).toBeNull();
  });
});

describe("webrtc link", () => {
  function negotiate() {
    const s = pipe();
    const timers = new ManualTimers();
    const peers: FakePeer[] = [];
    const make = (initiator: boolean, signaling: RtcSignaling) =>
      openRtcLink({
        iceServers: [],
        initiator,
        signaling,
        timers,
        createPeer: (c) => {
          const p = new FakePeer(c);
          peers.push(p);
          return asPeer(p);
        },
      });
    const la = make(true, s.a);
    const lb = make(false, s.b);
    return { s, timers, peers, la, lb };
  }

  it("negotiates, opens on both sides and carries frames", async () => {
    const { peers, la, lb } = negotiate();
    await settle();
    const [pa, pb] = peers as [FakePeer, FakePeer];
    expect(pb.remote).toBe("v=0 offer");
    expect(pa.remote).toBe("v=0 answer");
    // The responder gets its channel from the initiator's.
    const ca = pa.channel!;
    const cb = new FakeChannel(ca.label);
    ca.other = cb;
    cb.other = ca;
    pb.ondatachannel?.({ channel: cb });
    ca.open();
    cb.open();
    const [linkA, linkB] = await Promise.all([la, lb]);
    expect(linkA.kind).toBe("webrtc-dc");
    expect(ca.binaryType).toBe("arraybuffer");

    const got: number[][] = [];
    linkB.onBytes((b) => got.push([...b]));
    linkA.send(new Uint8Array([4, 5, 6]));
    expect(got).toEqual([[4, 5, 6]]);

    // Frame size contract: 16384 passes, 16385 is refused, empty frames are not sent.
    const big: number[] = [];
    linkB.onBytes((b) => big.push(b.length));
    linkA.send(new Uint8Array(16384));
    expect(big).toEqual([16384]);
    expect(() => linkA.send(new Uint8Array(16385))).toThrow(RangeError);
    linkA.send(new Uint8Array(0));
    expect(ca.sent).toHaveLength(2);

    // Oversize or text messages from the peer are ignored.
    cb.send(new Uint8Array(16385));
    ca.onmessage?.({ data: new Uint8Array(16385).buffer });
    ca.onmessage?.({ data: "text" });
    // The data channel is unordered and unreliable (the session layer above resends).
    expect(pa.channel).toBe(ca);
  });

  it("creates the channel unordered without retransmits", () => {
    const calls: unknown[] = [];
    const s = pipe();
    void openRtcLink({
      iceServers: [],
      initiator: true,
      signaling: s.a,
      timers: new ManualTimers(),
      createPeer: (c) => {
        const p = new FakePeer(c);
        const orig = p.createDataChannel.bind(p);
        (p as unknown as { createDataChannel: unknown }).createDataChannel = (
          l: string,
          init: unknown,
        ) => {
          calls.push(init);
          return orig(l);
        };
        return asPeer(p);
      },
    }).catch(() => undefined);
    expect(calls).toEqual([{ ordered: false, maxRetransmits: 0 }]);
  });

  it("queues candidates that arrive before the remote description", async () => {
    const s = pipe();
    const p = new FakePeer({});
    const link = openRtcLink({
      iceServers: [],
      initiator: false,
      signaling: s.b,
      timers: new ManualTimers(),
      createPeer: () => asPeer(p),
    });
    link.catch(() => undefined);
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    s.a.send(enc({ t: "ice", c: { candidate: "c1", sdpMid: "0" } }));
    await settle();
    expect(p.added).toEqual([]);
    s.a.send(enc({ t: "offer", sdp: "o" }));
    await settle();
    expect(p.added).toEqual([{ candidate: "c1", sdpMid: "0" }]);
    s.a.send(enc({ t: "ice", c: { candidate: "c2" } }));
    await settle();
    expect(p.added.map((c) => c.candidate)).toEqual(["c1", "c2"]);
  });

  it("sends local candidates only through the signalling pipe", async () => {
    const s = pipe();
    const p = new FakePeer({});
    const spy = vi.spyOn(console, "log");
    const info = vi.spyOn(console, "info");
    const warn = vi.spyOn(console, "warn");
    void openRtcLink({
      iceServers: [],
      initiator: true,
      signaling: s.a,
      timers: new ManualTimers(),
      createPeer: () => asPeer(p),
    }).catch(() => undefined);
    p.emitCandidate({ candidate: "candidate:1 1 udp 1 192.0.2.1 5000 typ host", sdpMid: "0" });
    p.onicecandidate?.({ candidate: null });
    await settle();
    const kinds = s.log.map((m) => decodeSignal(m)?.t);
    expect(kinds).toContain("ice");
    expect(kinds).toContain("ice-end");
    expect(spy).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("rejects with timeout when the channel never opens, and closes the peer", async () => {
    const { timers, peers, la, lb } = negotiate();
    la.catch(() => undefined);
    // The timers are shared, so the responder times out as well.
    lb.catch(() => undefined);
    await settle();
    timers.fireAll();
    await expect(la).rejects.toMatchObject({ reason: "timeout" });
    expect(peers[0]!.closedCount).toBeGreaterThan(0);
  });

  it("rejects with failed when the connection fails", async () => {
    const { peers, la } = negotiate();
    la.catch(() => undefined);
    await settle();
    peers[0]!.connectionState = "failed";
    peers[0]!.onconnectionstatechange?.();
    await expect(la).rejects.toBeInstanceOf(RtcLinkError);
  });

  it("an open link closes once when the channel closes, and stops delivering", async () => {
    const { peers, la, lb } = negotiate();
    await settle();
    const [pa, pb] = peers as [FakePeer, FakePeer];
    const ca = pa.channel!;
    const cb = new FakeChannel(ca.label);
    ca.other = cb;
    cb.other = ca;
    pb.ondatachannel?.({ channel: cb });
    ca.open();
    cb.open();
    const [linkA] = await Promise.all([la, lb]);
    const reasons: string[] = [];
    linkA.onClose((r) => reasons.push(r));
    const got: number[] = [];
    linkA.onBytes((b) => got.push(b.length));
    ca.close();
    linkA.close();
    expect(reasons).toHaveLength(1);
    ca.onmessage?.({ data: new Uint8Array(3).buffer });
    expect(got).toEqual([]);
    linkA.send(new Uint8Array([1])); // no throw after close
  });

  it("drops frames instead of queueing when the channel is backed up", async () => {
    const { peers, la, lb } = negotiate();
    await settle();
    const [pa, pb] = peers as [FakePeer, FakePeer];
    const ca = pa.channel!;
    const cb = new FakeChannel(ca.label);
    ca.other = cb;
    pb.ondatachannel?.({ channel: cb });
    ca.open();
    cb.open();
    const [linkA] = await Promise.all([la, lb]);
    ca.bufferedAmount = 2 << 20;
    linkA.send(new Uint8Array([1]));
    expect(ca.sent).toHaveLength(0);
  });

  it("reports unsupported when there is no RTCPeerConnection", async () => {
    const s = pipe();
    await expect(
      openRtcLink({ iceServers: [], initiator: true, signaling: s.a, timers: new ManualTimers() }),
    ).rejects.toMatchObject({ reason: "unsupported" });
  });
});
