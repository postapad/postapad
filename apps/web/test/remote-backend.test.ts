// The remote backend's connection logic against an in-process fake server over memory links (no binary): rpc
// framing, opening a vault, resuming after a lost link, a new session after the server forgot the old one, offline
// errors and closing. The real server runs in remote-conformance.test.ts.
import { describe, expect, it } from "vitest";
import {
  PeerSession,
  isInitiator,
  memoryLinkPair,
  pairedHandshakes,
  type Channel,
  type MemoryLinkPair,
  type SessionClock,
  type SessionCrypto,
  type WsDirectLink,
} from "@postapad/protocol";
import type { StorageEvent } from "@postapad/core";
import { testCrypto } from "../src/share/pairing/test-support";
import {
  RECONNECT_MAX_MS,
  RpcReassembler,
  fragmentRpc,
  openRemoteBackend,
  remoteCapabilities,
  type RemoteDeps,
} from "../src/storage/remote-backend";

class Clock implements SessionClock {
  t = 1_000_000;
  private timers: { at: number; fn: () => void }[] = [];
  now(): number {
    return this.t;
  }
  setTimer(fn: () => void, ms: number): () => void {
    const timer = { at: this.t + ms, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((x) => x !== timer);
    };
  }
  /** Moves time forward, running due timers in time order. */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = end;
  }
}

// setImmediate, not setTimeout(0): a timer is clamped to 1 ms (about 15 ms on some Windows hosts), so the old loop took
// seconds per call on a busy machine and the tests ran past their timeout.
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

const enc = new TextEncoder();
const dec = new TextDecoder();

function sessionCrypto(): SessionCrypto {
  const c = testCrypto();
  return {
    Handshake: {
      session: (i, l, r) => c.sessionHandshake(i, l, r),
      pairing: (i, l, p) => c.pairingHandshake(i, l, p),
    },
    fingerprint: (k) => c.fingerprint(k),
    sessionVersion: () => c.sessionVersion(),
  };
}

const CAPS = {
  kind: "electron-folder",
  persistent: true,
  folders: true,
  fileNames: true,
  blobs: true,
  externalChanges: true,
  vaultFiles: true,
  revisions: true,
  textSearch: true,
  foreignFiles: true,
  ledger: true,
};
const LIMITS = {
  maxFrameBytes: 1 << 26,
  maxNoteBytes: 1 << 24,
  maxBlobBytes: 1 << 24,
  maxBatchItems: 1000,
  maxReadMany: 500,
  maxInFlightPerConn: 32,
};

/** A server that answers hello, open and list, and can forget its sessions (a restart). */
class FakeServer {
  readonly crypto = testCrypto();
  readonly priv = this.crypto.generatePrivateKey();
  readonly pub = this.crypto.publicKey(this.priv);
  private current: PeerSession | null = null;
  pair: MemoryLinkPair | null = null;
  readonly methods: string[] = [];
  notes = 0;

  constructor(
    private readonly clock: Clock,
    private readonly clientPub: Uint8Array,
  ) {}

  private session(): PeerSession {
    if (this.current) return this.current;
    const c = sessionCrypto();
    const s = new PeerSession({
      initiator: isInitiator(this.pub, this.clientPub),
      handshake: pairedHandshakes(c, this.priv, this.clientPub),
      crypto: c,
      clock: this.clock,
      sessionId: globalThis.crypto.getRandomValues(new Uint8Array(16)),
    });
    s.onClose(() => {
      if (this.current === s) this.current = null;
    });
    this.serve(s.channel("rpc"));
    this.current = s;
    return s;
  }

  private serve(rpc: Channel): void {
    const parts = new RpcReassembler(1 << 20);
    const reply = (msg: unknown) => {
      for (const f of fragmentRpc(enc.encode(JSON.stringify(msg))))
        void rpc.send(f).catch(() => undefined);
    };
    rpc.onMessage((m) => {
      const whole = parts.push(m);
      if (!(whole instanceof Uint8Array)) return;
      const req = JSON.parse(dec.decode(whole)) as { id: number; method: string };
      this.methods.push(req.method);
      const ok = (result: unknown) => {
        reply({ t: "res", id: req.id, ok: true, result });
      };
      switch (req.method) {
        case "hello":
          ok({
            serverApi: 1,
            protocolV: 1,
            fingerprint: "1",
            deviceId: "dev",
            name: "d",
            invite: false,
            vaults: [{ id: "main", role: "editor" }],
            vault: null,
            maxMessageBytes: 1 << 20,
          });
          return;
        case "open":
          ok({
            vault: "main",
            role: "editor",
            mode: "co-edit",
            readOnly: false,
            capabilities: CAPS,
            limits: LIMITS,
          });
          return;
        case "list":
          this.notes++;
          reply({
            t: "evt",
            origin: "external",
            event: { kind: "group", change: "created", path: "g" },
          });
          ok([]);
          return;
        default:
          reply({
            t: "res",
            id: req.id,
            ok: false,
            error: { code: "unknown-method", message: "no" },
          });
      }
    });
  }

  /**
   * The client's `connect`: a new memory link whose far end joins the server's current session. The far end attaches
   * when the client starts listening, so a first handshake message of the server is never sent to nobody.
   */
  connect = (): Promise<WsDirectLink> => {
    const pair = memoryLinkPair({ kind: "ws-direct", auto: true });
    this.pair = pair;
    let attached = false;
    const near = pair.a;
    const onBytes = near.onBytes.bind(near);
    near.onBytes = (listener) => {
      const off = onBytes(listener);
      if (!attached) {
        attached = true;
        this.session().attach(pair.b);
      }
      return off;
    };
    return Promise.resolve(Object.assign(near, { closeCode: null }));
  };

  /** Loses the link (as a network drop). */
  drop(): void {
    this.pair?.cut();
  }

  /** Forgets every session without telling the client (a restart). */
  restart(): void {
    this.current = null;
    this.drop();
  }
}

function setup() {
  const clock = new Clock();
  const c = testCrypto();
  const noisePrivate = c.generatePrivateKey();
  const device = { noisePrivate, noisePublic: c.publicKey(noisePrivate) };
  const server = new FakeServer(clock, device.noisePublic);
  const deps: RemoteDeps = {
    crypto: c,
    connect: () => server.connect(),
    clock,
    randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
    random: () => 0,
  };
  const open = () => openRemoteBackend(deps, device, { serverPublic: server.pub, vault: "main" });
  return { clock, server, open };
}

describe("rpc framing", () => {
  it("splits at the message limit and joins again", () => {
    for (const n of [0, 1, 16254, 16255, 16256, 50_000]) {
      const msg = Uint8Array.from({ length: n }, (_, i) => i % 251);
      const frags = fragmentRpc(msg);
      expect(frags.length).toBe(Math.max(1, Math.ceil(n / 16255)));
      const r = new RpcReassembler(1 << 20);
      let out: ReturnType<RpcReassembler["push"]> = null;
      for (const f of frags) out = r.push(f);
      expect(out).toEqual(msg);
    }
    const small = new RpcReassembler(10);
    let last: ReturnType<RpcReassembler["push"]> = null;
    for (const f of fragmentRpc(new Uint8Array(40_000))) last = small.push(f);
    expect(last).toBe("too-large");
    expect(small.push(new Uint8Array([7]))).toBe("bad-fragment");
  });
});

describe("remote backend over a fake server", () => {
  it("opens the vault, hides capabilities, and maps events", async () => {
    const { open, server } = setup();
    const b = await open();
    expect(b.capabilities).toEqual(remoteCapabilities(CAPS));
    expect(server.methods).toEqual(["hello", "open"]);
    const events: StorageEvent[] = [];
    b.watch((e) => events.push(e));
    expect(await b.list()).toEqual([]);
    expect(events).toEqual([{ kind: "group", change: "created", path: "g", origin: "external" }]);
    await b.close();
    expect(b.connection.state).toBe("closed");
    await expect(b.list()).rejects.toMatchObject({ code: "unavailable" });
  });

  it("is offline while the link is lost and resumes the same session", async () => {
    const { open, server, clock } = setup();
    const b = await open();
    const events: string[] = [];
    b.watch((e) => events.push(e.kind));
    server.drop();
    expect(b.connection.state).toBe("reconnecting");
    await expect(b.list()).rejects.toMatchObject({ code: "unavailable", reason: "offline" });
    clock.advance(RECONNECT_MAX_MS);
    await settle();
    expect(b.connection.state).toBe("open");
    expect(b.connection.epoch).toBe(1);
    expect(await b.list()).toEqual([]);
    expect(events).not.toContain("reset");
    // No second hello or open: the server's session went on.
    expect(server.methods.filter((m) => m === "open")).toHaveLength(1);
    await b.close();
  });

  it("starts a new session when the server forgot the old one", async () => {
    const { open, server, clock } = setup();
    const b = await open();
    const events: string[] = [];
    b.watch((e) => events.push(e.kind));
    server.restart();
    for (let i = 0; i < 4 && b.connection.epoch < 2; i++) {
      clock.advance(RECONNECT_MAX_MS);
      await settle();
    }
    expect(b.connection.epoch).toBe(2);
    expect(b.connection.state).toBe("open");
    expect(events).toContain("reset");
    expect(server.methods.filter((m) => m === "open")).toHaveLength(2);
    expect(await b.list()).toEqual([]);
    await b.close();
  });

  it("gives up a session that had no link for as long as the server keeps one", async () => {
    const { open, server, clock } = setup();
    const b = await open();
    let refused = 0;
    const connect = server.connect;
    server.connect = () => {
      refused++;
      return Promise.reject(new Error("offline"));
    };
    server.drop();
    for (let i = 0; i < 6; i++) {
      clock.advance(RECONNECT_MAX_MS);
      await settle();
    }
    expect(refused).toBeGreaterThan(1);
    expect(b.connection.state).toBe("reconnecting");
    server.connect = connect;
    server.restart();
    for (let i = 0; i < 4 && b.connection.epoch < 2; i++) {
      clock.advance(RECONNECT_MAX_MS);
      await settle();
    }
    expect(b.connection.epoch).toBe(2);
    await b.close();
  });
});
