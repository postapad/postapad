// The peer backend over in-memory device sessions: a fake home answers the server's `rpc` messages (the same framing as a
// direct connection). Pairing alone opens nothing (not a member -> `unknown-device`), an invite makes a member, a viewer
// cannot write, and a lost session is replaced and the vault opened again.
import { describe, expect, it } from "vitest";
import type { Channel, SessionClock } from "@postapad/protocol";
import {
  PeerConnection,
  joinPairedHome,
  openPeerBackend,
  peerChannelName,
  type PeerDeviceSession,
  type PeerDeps,
  type PeerSessions,
} from "./peer-backend";
import {
  REQUEST_TIMEOUT_MS,
  RemoteServerError,
  RpcReassembler,
  SESSION_KEEP_MS,
  fragmentRpc,
} from "./remote-backend";

const enc = new TextEncoder();
const dec = new TextDecoder();

class Pipe implements Channel {
  peer: Pipe | null = null;
  private readonly ls = new Set<(m: Uint8Array, id: string) => void>();
  constructor(readonly name: string) {}
  send(m: Uint8Array): Promise<void> {
    const p = this.peer;
    queueMicrotask(() => {
      for (const l of [...(p?.ls ?? [])]) l(m, "i");
    });
    return Promise.resolve();
  }
  onMessage(l: (m: Uint8Array, id: string) => void): () => void {
    this.ls.add(l);
    return () => this.ls.delete(l);
  }
}

interface Home {
  member: boolean;
  role: "owner" | "editor" | "viewer";
  vault: string;
  answer: boolean;
  writes: string[];
}

/** One device session whose far end is a fake home serving the server's rpc methods. */
class FakeDs implements PeerDeviceSession {
  isOpen = false;
  private opens: (() => void)[] = [];
  private ends: (() => void)[] = [];
  private changes: (() => void)[] = [];
  closedByUs = false;
  private readonly chans = new Map<string, Pipe>();
  private readonly far = new Map<string, Pipe>();
  session = {
    channel: (name: string): Channel => {
      let c = this.chans.get(name);
      if (!c) {
        c = new Pipe(name);
        const f = new Pipe(name);
        c.peer = f;
        f.peer = c;
        this.chans.set(name, c);
        this.far.set(name, f);
        if (name === peerChannelName("rpc")) this.serve(f);
      }
      return c;
    },
  };
  constructor(private readonly home: Home) {}
  onOpen(l: () => void): () => void {
    this.opens.push(l);
    return () => undefined;
  }
  onEnd(l: () => void): () => void {
    this.ends.push(l);
    return () => undefined;
  }
  onChange(l: () => void): () => void {
    this.changes.push(l);
    return () => undefined;
  }
  close(): void {
    this.closedByUs = true;
    this.end();
  }
  /** The link is lost; the session itself goes on (it may resume). */
  lose(): void {
    this.isOpen = false;
    for (const l of this.changes) l();
  }
  resume(): void {
    this.isOpen = true;
    for (const l of this.changes) l();
  }
  open(): void {
    this.isOpen = true;
    for (const l of this.opens) l();
  }
  end(): void {
    this.isOpen = false;
    for (const l of this.ends) l();
  }

  private serve(f: Pipe): void {
    const inbox = new RpcReassembler(1 << 20);
    f.onMessage((frag) => {
      if (!this.home.answer) return;
      const whole = inbox.push(frag);
      if (!(whole instanceof Uint8Array)) return;
      const req = JSON.parse(dec.decode(whole)) as { id: number; method: string; params: unknown };
      const reply = (ok: boolean, body: unknown): void => {
        const msg = enc.encode(
          JSON.stringify(
            ok
              ? { t: "res", id: req.id, ok: true, result: body }
              : { t: "res", id: req.id, ok: false, error: body },
          ),
        );
        for (const part of fragmentRpc(msg)) void f.send(part);
      };
      const h = this.home;
      switch (req.method) {
        case "hello":
          reply(true, {
            serverApi: 1,
            protocolV: 1,
            fingerprint: "",
            deviceId: h.member ? "d1" : null,
            name: null,
            invite: !h.member,
            vaults: h.member ? [{ id: h.vault, role: h.role }] : [],
            vault: null,
            maxMessageBytes: 1 << 20,
          });
          return;
        case "redeem":
          if ((req.params as { code?: string }).code === "GOOD") {
            h.member = true;
            reply(true, { deviceId: "d1", vaults: { [h.vault]: h.role } });
          } else reply(false, { code: "invite-rejected", message: "no" });
          return;
        case "open":
          reply(true, {
            vault: h.vault,
            role: h.role,
            mode: "co-edit",
            readOnly: false,
            capabilities: {
              kind: "folder",
              persistent: true,
              folders: true,
              fileNames: true,
              blobs: true,
              externalChanges: true,
              vaultFiles: true,
              revisions: true,
              ledger: false,
              textSearch: false,
              foreignFiles: false,
            },
            limits: { maxNoteBytes: 1 << 20 },
          });
          return;
        case "list":
          reply(true, []);
          return;
        case "create":
          if (h.role === "viewer") reply(false, { code: "denied", message: "read only" });
          else {
            h.writes.push(req.method);
            reply(false, { code: "internal", message: "not modelled" });
          }
          return;
        default:
          reply(false, { code: "unknown-method", message: req.method });
      }
    });
  }
}

class FakeSessions implements PeerSessions {
  hooks: ((id: string, ds: PeerDeviceSession) => void)[] = [];
  wants = 0;
  released = 0;
  constructor(readonly deviceId = "home") {}
  want(): () => void {
    this.wants++;
    return () => {
      this.released++;
    };
  }
  onDeviceSession(fn: (id: string, ds: PeerDeviceSession) => void): () => void {
    this.hooks.push(fn);
    return () => undefined;
  }
  /** The manager creates a device session for `id` and starts it. */
  start(id: string, ds: FakeDs): void {
    for (const h of this.hooks) h(id, ds);
    ds.open();
  }
}

function deps(sessions: PeerSessions, clock?: SessionClock): PeerDeps {
  return { sessions, clock: clock ?? { now: () => 0, setTimer: () => () => undefined } };
}

/** A clock whose timers run only when the test advances it. */
class ManualClock implements SessionClock {
  t = 0;
  private timers: { at: number; fn: () => void; live: boolean }[] = [];
  now = (): number => this.t;
  setTimer = (fn: () => void, ms: number): (() => void) => {
    const timer = { at: this.t + ms, fn, live: true };
    this.timers.push(timer);
    return () => {
      timer.live = false;
    };
  };
  advance(ms: number): void {
    this.t += ms;
    for (const timer of [...this.timers])
      if (timer.live && timer.at <= this.t) {
        timer.live = false;
        timer.fn();
      }
  }
}

const home = (o: Partial<Home> = {}): Home => ({
  member: true,
  role: "editor",
  vault: "v1",
  answer: true,
  writes: [],
  ...o,
});

describe("peer backend", () => {
  it("opens a member's vault through the device session and lists it", async () => {
    const s = new FakeSessions();
    const p = openPeerBackend(deps(s), "home", "v1");
    s.start("home", new FakeDs(home()));
    const b = await p;
    expect(b.role).toBe("editor");
    expect(b.readOnly).toBe(false);
    expect(b.capabilities.kind).toBe("remote");
    expect(await b.list()).toEqual([]);
    await b.close();
    expect(s.released).toBeGreaterThan(0);
  });

  it("ignores the device sessions of other devices", async () => {
    const s = new FakeSessions();
    const p = openPeerBackend(deps(s), "home", "v1");
    const other = new FakeDs(home({ answer: false }));
    s.start("someone-else", other);
    s.start("home", new FakeDs(home()));
    await expect(p).resolves.toBeDefined();
  });

  it("refuses a paired device that is not a member: pairing alone opens nothing", async () => {
    const s = new FakeSessions();
    const p = openPeerBackend(deps(s), "home", "v1");
    s.start("home", new FakeDs(home({ member: false })));
    await expect(p).rejects.toMatchObject({ name: "RemoteServerError", code: "unknown-device" });
  });

  it("a viewer reads and its write is refused as read-only", async () => {
    const s = new FakeSessions();
    const p = openPeerBackend(deps(s), "home", "v1");
    s.start("home", new FakeDs(home({ role: "viewer" })));
    const b = await p;
    expect(b.readOnly).toBe(true);
    await expect(b.create("x")).rejects.toMatchObject({ code: "read-only" });
  });

  it("denies a vault the device is not a member of", async () => {
    const s = new FakeSessions();
    const p = openPeerBackend(deps(s), "home", "other");
    s.start("home", new FakeDs(home()));
    await expect(p).rejects.toMatchObject({ code: "denied" });
  });

  it("fails as unreachable when the session ends before it was ready", async () => {
    const s = new FakeSessions();
    const p = openPeerBackend(deps(s), "home", "v1");
    const ds = new FakeDs(home({ answer: false }));
    s.start("home", ds);
    ds.end();
    await expect(p).rejects.toMatchObject({ code: "unreachable" });
  });

  it("goes on after a lost session: reconnecting, then the vault is opened again on the next one", async () => {
    const s = new FakeSessions();
    const p = openPeerBackend(deps(s), "home", "v1");
    const first = new FakeDs(home());
    s.start("home", first);
    const b = await p;
    const states: string[] = [];
    b.connection.onState((x) => states.push(x));
    first.end();
    expect(b.connection.state).toBe("reconnecting");
    await expect(b.list()).rejects.toMatchObject({ code: "unavailable" });
    s.start("home", new FakeDs(home()));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(b.connection.state).toBe("open");
    expect(b.connection.epoch).toBe(2);
    expect(await b.list()).toEqual([]);
  });

  it("shows offline while the device session has no link, and is open again when it resumes", async () => {
    const s = new FakeSessions();
    const clock = new ManualClock();
    const p = openPeerBackend(deps(s, clock), "home", "v1");
    const ds = new FakeDs(home());
    s.start("home", ds);
    const b = await p;
    ds.lose();
    expect(b.connection.state).toBe("reconnecting");
    await expect(b.list()).rejects.toMatchObject({ code: "unavailable" });
    ds.resume();
    expect(b.connection.state).toBe("open");
    expect(await b.list()).toEqual([]);
  });

  it("a session that stays without a link is ended after the keep time", async () => {
    const s = new FakeSessions();
    const clock = new ManualClock();
    const p = openPeerBackend(deps(s, clock), "home", "v1");
    const ds = new FakeDs(home());
    s.start("home", ds);
    const b = await p;
    ds.lose();
    clock.advance(SESSION_KEEP_MS - 1);
    expect(ds.closedByUs).toBe(false);
    clock.advance(1);
    expect(ds.closedByUs).toBe(true);
    expect(b.connection.state).toBe("reconnecting");
  });

  it("a request without an answer ends as outcome unknown and the session is replaced", async () => {
    const s = new FakeSessions();
    const clock = new ManualClock();
    const h = home();
    const conn = new PeerConnection(deps(s, clock), "home");
    const started = conn.start("v1");
    const ds = new FakeDs(h);
    s.start("home", ds);
    await started;
    h.answer = false; // the home computer stops answering
    const answered = conn.call("list").then(
      () => null,
      (e: unknown) => e,
    );
    await new Promise((r) => setTimeout(r, 0));
    clock.advance(REQUEST_TIMEOUT_MS);
    expect(await answered).toMatchObject({ code: "outcome-unknown" });
    expect(ds.closedByUs).toBe(true);
    expect(conn.state).toBe("reconnecting");
  });

  it("closing while a request is in flight reports outcome unknown", async () => {
    const s = new FakeSessions();
    const h = home();
    const p = openPeerBackend(deps(s), "home", "v1");
    s.start("home", new FakeDs(h));
    const b = await p;
    h.answer = false;
    const pending = b.create("x").then(
      () => null,
      (e: unknown) => e,
    );
    await new Promise((r) => setTimeout(r, 0));
    await b.close();
    expect(await pending).toMatchObject({ detail: "outcome-unknown" });
  });

  it("joins with an invite and finds the vaults; a wrong code is rejected", async () => {
    const s = new FakeSessions();
    const h = home({ member: false });
    const joined = joinPairedHome(deps(s), "home", { code: "GOOD", name: "Phone" });
    s.start("home", new FakeDs(h));
    expect(await joined).toEqual({ v1: "editor" });

    const s2 = new FakeSessions();
    const bad = joinPairedHome(deps(s2), "home", { code: "BAD", name: "Phone" });
    s2.start("home", new FakeDs(home({ member: false })));
    await expect(bad).rejects.toMatchObject({ code: "invite-rejected" });
  });

  it("without a code, a non-member finds nothing and is told it is not a member", async () => {
    const s = new FakeSessions();
    const p = joinPairedHome(deps(s), "home", { name: "Phone" });
    s.start("home", new FakeDs(home({ member: false })));
    await expect(p).rejects.toBeInstanceOf(RemoteServerError);
    await expect(p).rejects.toMatchObject({ code: "unknown-device" });
  });

  it("only a started connection takes sessions, and only once", async () => {
    const s = new FakeSessions();
    const c = new PeerConnection(deps(s), "home");
    void c.start("v1").catch(() => undefined);
    await expect(c.start("v1")).rejects.toThrow();
    c.close();
    expect(s.released).toBe(1);
  });
});
