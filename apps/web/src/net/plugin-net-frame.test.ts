import { describe, expect, it } from "vitest";
import type { SocketLike } from "../plugins/broker";
import {
  NetGate,
  NetGateError,
  type NetFrameHandle,
  type NetFrameIdentity,
} from "./plugin-net-frame";

const PAGE = "https://app.example";
const A = "https://a.example";
const B = "https://b.example";

class FakeSocket implements SocketLike {
  protocol = "";
  binaryType = "blob";
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: unknown[] = [];
  send(d: string | Uint8Array): void {
    this.sent.push(d);
  }
  close(): void {
    this.onclose?.({ code: 1000, reason: "", wasClean: true });
  }
}

class FakeFrame implements NetFrameHandle {
  log: string[] = [];
  removed = false;
  locks: string[] = [];
  sockets: FakeSocket[] = [];
  fetchCalls: { url: string; signal?: AbortSignal | null }[] = [];
  identity: NetFrameIdentity = {
    origin: PAGE,
    marker: "net-frame",
    pathname: "/plugin-net.html",
  };
  respond: (url: string, init: RequestInit) => Promise<Response> = () =>
    Promise.resolve(new Response("ok", { status: 200 }));
  private resolveLoad!: () => void;
  private rejectLoad!: (e: Error) => void;
  readonly loaded = new Promise<void>((res, rej) => {
    this.resolveLoad = res;
    this.rejectLoad = rej;
  });
  load(): void {
    this.resolveLoad();
  }
  fail(): void {
    this.rejectLoad(new Error("load"));
  }
  inspect(): NetFrameIdentity {
    this.log.push("inspect");
    return this.identity;
  }
  lock(policy: string): void {
    this.log.push("lock");
    this.locks.push(policy);
  }
  fetch(url: string, init: RequestInit): Promise<Response> {
    this.log.push("fetch");
    this.fetchCalls.push({ url, signal: init.signal });
    return this.respond(url, init);
  }
  openSocket(): SocketLike {
    this.log.push("socket");
    const s = new FakeSocket();
    this.sockets.push(s);
    return s;
  }
  remove(): void {
    this.removed = true;
  }
}

function setup(initial: string[]) {
  const frames: FakeFrame[] = [];
  let origins = initial;
  const gate = new NetGate({
    factory: () => {
      const f = new FakeFrame();
      frames.push(f);
      return f;
    },
    origins: () => origins,
    pageOrigin: PAGE,
  });
  return {
    gate,
    frames,
    set: (o: string[]) => {
      origins = o;
      gate.refresh();
    },
  };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe("NetGate", () => {
  it("verifies the frame, then locks it to exactly the granted origins, before any request", async () => {
    const { gate, frames } = setup([A]);
    const p = gate.fetch(`${A}/x`, {}, 100);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.log).toEqual([]);
    frames[0]!.load();
    const res = await p;
    expect(await res.text()).toBe("ok");
    expect(frames[0]!.log).toEqual(["inspect", "lock", "fetch"]);
    expect(frames[0]!.locks).toEqual([`connect-src ${A} wss://a.example`]);
  });

  it("refuses an origin that is not granted, and makes no frame for it", async () => {
    const { gate, frames } = setup([A]);
    await expect(gate.fetch(`${B}/`, {}, 100)).rejects.toMatchObject({ code: "unavailable" });
    expect(frames).toHaveLength(0);
    await expect(gate.ensure(B)).rejects.toBeInstanceOf(NetGateError);
  });

  it("fails every waiting call when the frame is not the net page", async () => {
    const { gate, frames } = setup([A]);
    const p1 = gate.fetch(`${A}/1`, {}, 100);
    const p2 = gate.ensure(A);
    frames[0]!.identity = { ...frames[0]!.identity, marker: null };
    frames[0]!.load();
    await expect(p1).rejects.toMatchObject({ code: "unavailable" });
    await expect(p2).rejects.toMatchObject({ code: "unavailable" });
    expect(frames[0]!.locks).toEqual([]);
    expect(frames[0]!.removed).toBe(true);
  });

  it("fails when the frame does not load", async () => {
    const { gate, frames } = setup([A]);
    const p = gate.ensure(A);
    frames[0]!.fail();
    await expect(p).rejects.toMatchObject({ code: "unavailable" });
    expect(frames[0]!.removed).toBe(true);
  });

  it("routes to the newest epoch that admits the origin; a wider grant makes a new epoch", async () => {
    const { gate, frames, set } = setup([A]);
    const p = gate.ensure(A);
    frames[0]!.load();
    await p;
    set([A, B]);
    const q = gate.ensure(B);
    expect(frames).toHaveLength(2);
    frames[1]!.load();
    await q;
    expect(frames[1]!.locks[0]).toContain("https://b.example");
    // A is admitted by the new epoch too, so the newest one takes it; the old epoch is draining and idle: removed.
    await gate.fetch(`${A}/`, {}, 100);
    expect(frames[1]!.log.filter((l) => l === "fetch")).toHaveLength(1);
    expect(frames[0]!.log).not.toContain("fetch");
    expect(frames[0]!.removed).toBe(true);
  });

  it("removes a draining epoch only when nothing is in flight or open", async () => {
    const { gate, frames, set } = setup([A]);
    const sp = gate.openSocket("wss://a.example/s", []);
    frames[0]!.load();
    const sock = await sp;
    set([B]);
    expect(gate.epochStates()[0]).toMatchObject({ state: "draining", holds: 1 });
    expect(frames[0]!.removed).toBe(false);
    sock.close();
    expect(frames[0]!.removed).toBe(true);
    expect(gate.epochStates()).toHaveLength(0);
  });

  it("never routes to a draining epoch", async () => {
    const { gate, frames, set } = setup([A]);
    const sp = gate.openSocket("wss://a.example/s", []);
    frames[0]!.load();
    await sp;
    set([A, B]);
    const p = gate.ensure(A);
    expect(frames).toHaveLength(2);
    frames[1]!.load();
    await p;
    expect(frames[0]!.log).not.toContain("fetch");
  });

  it("aborts in-flight fetches to a revoked origin and refuses new ones", async () => {
    const { gate, frames, set } = setup([A]);
    const p = gate.fetch(`${A}/slow`, {}, 100);
    const f = frames[0]!;
    f.respond = (_u, init) =>
      new Promise<Response>((_res, rej) => {
        init.signal?.addEventListener("abort", () => rej(new Error("aborted")));
      });
    f.load();
    await tick();
    gate.revoke(A);
    await expect(p).rejects.toMatchObject({ code: "failed" });
    set([]);
    await expect(gate.fetch(`${A}/`, {}, 100)).rejects.toMatchObject({ code: "unavailable" });
  });

  it("passes the broker's abort signal through", async () => {
    const { gate, frames } = setup([A]);
    const outer = new AbortController();
    const p = gate.fetch(`${A}/`, { signal: outer.signal }, 100);
    const f = frames[0]!;
    f.respond = (_u, init) =>
      new Promise<Response>((_res, rej) => {
        init.signal?.addEventListener("abort", () => rej(new Error("aborted")));
      });
    f.load();
    await tick();
    outer.abort();
    await expect(p).rejects.toMatchObject({ code: "failed" });
  });

  it("refuses a response from another origin and one over the cap", async () => {
    const { gate, frames } = setup([A]);
    const p = gate.fetch(`${A}/`, {}, 3);
    const f = frames[0]!;
    f.respond = () => Promise.resolve(new Response("abcdef"));
    f.load();
    await expect(p).rejects.toMatchObject({ code: "too-large" });
    f.respond = () => {
      const r = new Response("x");
      Object.defineProperty(r, "url", { value: `${B}/` });
      return Promise.resolve(r);
    };
    await expect(gate.fetch(`${A}/`, {}, 100)).rejects.toMatchObject({ code: "failed" });
  });

  it("copies the response into the page's realm (status, headers, bytes)", async () => {
    const { gate, frames } = setup([A]);
    const p = gate.fetch(`${A}/`, {}, 100);
    frames[0]!.respond = () =>
      Promise.resolve(
        new Response(new Uint8Array([1, 2, 3]), { status: 201, headers: { "x-a": "b" } }),
      );
    frames[0]!.load();
    const res = await p;
    expect(res.status).toBe(201);
    expect(res.headers.get("x-a")).toBe("b");
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([1, 2, 3]);
    expect(gate.epochStates()[0]!.holds).toBe(0);
  });

  it("sets arraybuffer and copies binary socket data into a page-realm ArrayBuffer", async () => {
    const { gate, frames } = setup([A]);
    const sp = gate.openSocket("wss://a.example/s", ["p"]);
    frames[0]!.load();
    const sock = await sp;
    const raw = frames[0]!.sockets[0]!;
    expect(raw.binaryType).toBe("arraybuffer");
    const got: unknown[] = [];
    sock.onmessage = (e) => got.push(e.data);
    const src = new Uint8Array([9, 8]).buffer;
    raw.onmessage?.({ data: src });
    raw.onmessage?.({ data: "text" });
    expect(got[1]).toBe("text");
    expect(got[0]).toBeInstanceOf(ArrayBuffer);
    expect(got[0]).not.toBe(src);
    expect([...new Uint8Array(got[0] as ArrayBuffer)]).toEqual([9, 8]);
    sock.send("hi");
    expect(raw.sent).toEqual(["hi"]);
  });

  it("rejects a socket address a plugin may not use", async () => {
    const { gate } = setup([A]);
    await expect(gate.openSocket("ws://a.example/s", [])).rejects.toMatchObject({
      code: "unavailable",
    });
  });
});
