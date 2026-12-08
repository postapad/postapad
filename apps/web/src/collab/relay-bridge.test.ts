// The relay bridge: identity mapping (the device's authenticated key is what the engine is told), message framing
// between the device session's channels and the engine's peer calls, order, and what ends a bridged session.
import { describe, expect, it } from "vitest";
import { decodeBase64, encodeBase64, keyToHex, type Channel } from "@postapad/protocol";
import {
  BRIDGE_CHANNELS,
  BridgedPeer,
  RelayBridge,
  type BridgedSession,
  type PeerHost,
} from "./relay-bridge";

class FakeChannel implements Channel {
  readonly sent: Uint8Array[] = [];
  private readonly listeners = new Set<(m: Uint8Array, id: string) => void>();
  constructor(readonly name: string) {}
  send(m: Uint8Array): Promise<void> {
    this.sent.push(m);
    return Promise.resolve();
  }
  onMessage(l: (m: Uint8Array, id: string) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }
  deliver(m: Uint8Array): void {
    for (const l of [...this.listeners]) l(m, "x");
  }
}

class FakeDs implements BridgedSession {
  readonly chans = new Map<string, FakeChannel>();
  closed = false;
  private end: (() => void)[] = [];
  readonly session = {
    channel: (name: string): Channel => {
      let c = this.chans.get(name);
      if (!c) this.chans.set(name, (c = new FakeChannel(name)));
      return c;
    },
    remoteStatic: null as Uint8Array | null,
  };
  /** The key the pairing handshake authenticated (null: not yet). */
  setKey(k: Uint8Array | null): void {
    this.session.remoteStatic = k;
  }
  constructor() {
    this.setKey(new Uint8Array(32).fill(7));
  }
  onEnd(l: () => void): () => void {
    this.end.push(l);
    return () => undefined;
  }
  close(): void {
    this.closed = true;
    for (const l of this.end) l();
  }
}

type Call = Parameters<PeerHost["peer"]>[0];

class FakeHost implements PeerHost {
  readonly calls: Call[] = [];
  pollQueue: { channel: string; data: string }[][] = [];
  closedPoll = false;
  failSend = false;
  peer(call: Call): ReturnType<PeerHost["peer"]> {
    this.calls.push(call);
    switch (call.op) {
      case "open":
        return Promise.resolve({ ok: true, value: { session: 5 } });
      case "send":
        return Promise.resolve(
          this.failSend ? { ok: false, code: "not-found" } : { ok: true, value: {} },
        );
      case "poll": {
        const m = this.pollQueue.shift();
        if (m) return Promise.resolve({ ok: true, value: { messages: m, closed: false } });
        if (this.closedPoll)
          return Promise.resolve({ ok: true, value: { messages: [], closed: true } });
        // Nothing to say: wait until the test ends the loop.
        return new Promise(() => undefined);
      }
      default:
        return Promise.resolve({ ok: true, value: {} });
    }
  }
}

const clock = {
  now: () => 0,
  setTimer: () => () => undefined,
};
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe("relay bridge", () => {
  it("opens the engine session with the device's authenticated key, on its first message", async () => {
    const host = new FakeHost();
    const ds = new FakeDs();
    new BridgedPeer(host, ds, clock);
    await tick();
    // Nothing is opened for a device that has not said anything.
    expect(host.calls).toEqual([]);
    expect(ds.chans.has(BRIDGE_CHANNELS.rpc)).toBe(true);
    ds.chans.get("vault-rpc")!.deliver(new Uint8Array([0, 1, 2]));
    await tick();
    expect(host.calls[0]).toEqual({ op: "open", peer: keyToHex(new Uint8Array(32).fill(7)) });
    // The poll loop starts as soon as the session is open, so it may come before or after the first send.
    expect(host.calls.filter((c) => c.op === "send")).toMatchObject([
      { op: "send", session: 5, channel: "rpc" },
    ]);
  });

  it("hands nothing over while the device's key is not known", async () => {
    const host = new FakeHost();
    const ds = new FakeDs();
    ds.setKey(null);
    new BridgedPeer(host, ds, clock);
    ds.chans.get("vault-rpc")!.deliver(new Uint8Array([0, 1]));
    await tick();
    expect(host.calls).toEqual([]);
  });

  it("keeps the order of messages across channels and encodes them as base64", async () => {
    const host = new FakeHost();
    const ds = new FakeDs();
    new BridgedPeer(host, ds, clock);
    const rpc = ds.chans.get("vault-rpc")!;
    const sync = ds.chans.get("vault-sync")!;
    rpc.deliver(new Uint8Array([0, 65]));
    sync.deliver(new Uint8Array([9, 9, 9]));
    rpc.deliver(new Uint8Array([0, 66]));
    await tick();
    await tick();
    const sends = host.calls.filter((c): c is Extract<Call, { op: "send" }> => c.op === "send");
    expect(sends.map((s) => s.channel)).toEqual(["rpc", "sync", "rpc"]);
    expect(Array.from(decodeBase64(sends[0]!.data)!)).toEqual([0, 65]);
    expect(Array.from(decodeBase64(sends[1]!.data)!)).toEqual([9, 9, 9]);
  });

  it("sends what the engine answers on the matching device-session channel", async () => {
    const host = new FakeHost();
    host.pollQueue = [
      [
        { channel: "rpc", data: encodeBase64(new Uint8Array([0, 123])) },
        { channel: "policy", data: encodeBase64(new Uint8Array([4])) },
        { channel: "link", data: encodeBase64(new Uint8Array([1])) },
      ],
    ];
    const ds = new FakeDs();
    new BridgedPeer(host, ds, clock);
    ds.chans.get("vault-rpc")!.deliver(new Uint8Array([0, 1]));
    await tick();
    await tick();
    expect(ds.chans.get("vault-rpc")!.sent.map((m) => Array.from(m))).toEqual([[0, 123]]);
    expect(ds.chans.get("vault-policy")!.sent.map((m) => Array.from(m))).toEqual([[4]]);
    // A channel the bridge does not carry is never written.
    expect(ds.chans.has("link")).toBe(false);
  });

  it("ends the device session when the engine ends its session (member removed, bad invite)", async () => {
    const host = new FakeHost();
    host.closedPoll = true;
    const ds = new FakeDs();
    new BridgedPeer(host, ds, clock);
    ds.chans.get("vault-rpc")!.deliver(new Uint8Array([0, 1]));
    await tick();
    await tick();
    expect(ds.closed).toBe(true);
  });

  it("ends the device session when a send is refused", async () => {
    const host = new FakeHost();
    host.failSend = true;
    const ds = new FakeDs();
    new BridgedPeer(host, ds, clock);
    ds.chans.get("vault-rpc")!.deliver(new Uint8Array([0, 1]));
    await tick();
    await tick();
    expect(ds.closed).toBe(true);
  });

  it("closes the engine session when the device session ends, and stopAll lets every device go", async () => {
    const host = new FakeHost();
    const bridge = new RelayBridge(host, clock);
    const a = new FakeDs();
    bridge.attach(a);
    a.chans.get("vault-rpc")!.deliver(new Uint8Array([0, 1]));
    await tick();
    expect(bridge.size).toBe(1);
    bridge.stopAll();
    expect(a.closed).toBe(true);
    expect(host.calls.some((c) => c.op === "close" && c.session === 5)).toBe(true);
    expect(bridge.size).toBe(0);
  });
});
