import { beforeEach, describe, expect, it } from "vitest";
import {
  AI_LIMITS,
  AI_NETWORK,
  AiError,
  newAiSettings,
  type AiProviderConfig,
  type AiProxyEvent,
  type AiProxyRequest,
} from "@postapad/core";
import { fakeDesktop } from "../desktop/fake-api";
import {
  createDesktopTransport,
  declareDesktopAiOrigins,
  desktopAiOrigins,
  desktopNeedsReloadFor,
  resetDesktopAiDeclarationForTests,
  type DesktopTransportTimers,
} from "./desktop-transport";

/** Manual clock: timers fire only when the test says so. */
function manualTimers() {
  const live = new Map<number, { fn: () => void; ms: number }>();
  let next = 1;
  const timers: DesktopTransportTimers = {
    set: (fn, ms) => {
      live.set(next, { fn, ms });
      return next++;
    },
    clear: (h) => void live.delete(h as number),
  };
  return {
    timers,
    pendingMs: () => [...live.values()].map((t) => t.ms),
    fire: () => {
      for (const [h, t] of [...live]) {
        live.delete(h);
        t.fn();
      }
    },
  };
}

beforeEach(() => {
  resetDesktopAiDeclarationForTests();
});

function rig(base = "https://api.example.com/v1", timers?: DesktopTransportTimers) {
  const { api } = fakeDesktop();
  const listeners = new Set<(e: AiProxyEvent) => void>();
  const requests: AiProxyRequest[] = [];
  const aborted: number[] = [];
  const configured: [string, string][] = [];
  const ai = {
    ...api.ai,
    configure: (id: string, base: string) => Promise.resolve(void configured.push([id, base])),
    request: (r: AiProxyRequest) => void requests.push(r),
    abort: (id: number) => void aborted.push(id),
    onEvent: (cb: (e: AiProxyEvent) => void) => {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
  };
  const push = (e: AiProxyEvent) => {
    for (const l of [...listeners]) l(e);
  };
  const transport = createDesktopTransport(ai, () => base, timers ? { timers } : {});
  return { ai, transport, push, requests, aborted, configured, listeners };
}
const REQ = {
  providerId: "p",
  method: "POST" as const,
  url: "https://api.example.com/v1/m",
  headers: {},
  body: "{}",
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("desktop transport", () => {
  it("configures the base once and streams chunks until end", async () => {
    const t = rig();
    const ctl = new AbortController();
    const p = t.transport(REQ, ctl.signal);
    await tick();
    expect(t.configured).toEqual([["p", "https://api.example.com/v1"]]);
    const id = t.requests[0]!.id;
    t.push({ id, t: "head", status: 200, headers: { a: "b" } });
    const res = await p;
    expect(res.status).toBe(200);
    t.push({ id, t: "chunk", text: "he" });
    t.push({ id, t: "chunk", text: "llo" });
    t.push({ id, t: "end" });
    const got: string[] = [];
    for await (const c of res.body) got.push(c);
    expect(got).toEqual(["he", "llo"]);
    expect(t.listeners.size).toBe(0);
    const again = t.transport(REQ, ctl.signal);
    again.catch(() => undefined);
    await tick();
    expect(t.configured).toHaveLength(1);
  });

  it("rejects with an AiError when main errors before the head", async () => {
    const t = rig();
    const p = t.transport(REQ, new AbortController().signal);
    await tick();
    t.push({ id: t.requests[0]!.id, t: "error", kind: "auth", message: "no key" });
    await expect(p).rejects.toMatchObject({ kind: "auth" });
    await expect(p).rejects.toBeInstanceOf(AiError);
  });

  it("an error after the head fails the body; an unknown kind becomes network", async () => {
    const t = rig();
    const p = t.transport(REQ, new AbortController().signal);
    await tick();
    const id = t.requests[0]!.id;
    t.push({ id, t: "head", status: 200, headers: {} });
    const res = await p;
    t.push({ id, t: "chunk", text: "x" });
    t.push({ id, t: "error", kind: "weird" as never, message: "cut" });
    const it = res.body[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe("x");
    await expect(it.next()).rejects.toMatchObject({ kind: "network" });
  });

  it("abort tells main and rejects with aborted", async () => {
    const t = rig();
    const ctl = new AbortController();
    const p = t.transport(REQ, ctl.signal);
    await tick();
    const id = t.requests[0]!.id;
    ctl.abort();
    await expect(p).rejects.toMatchObject({ kind: "aborted" });
    expect(t.aborted).toEqual([id]);
    expect(t.listeners.size).toBe(0);
  });

  it("does not send anything when already aborted or without a base", async () => {
    const t = rig();
    const ctl = new AbortController();
    ctl.abort();
    await expect(t.transport(REQ, ctl.signal)).rejects.toMatchObject({ kind: "aborted" });
    expect(t.requests).toEqual([]);
  });

  it("request ids stay unique across rebuilt transports of the same page", async () => {
    const a = rig();
    const b = rig();
    a.transport(REQ, new AbortController().signal).catch(() => undefined);
    b.transport(REQ, new AbortController().signal).catch(() => undefined);
    await tick();
    expect(a.requests[0]!.id).not.toBe(b.requests[0]!.id);
  });

  it("times out before the head: aborts in main and rejects with timeout", async () => {
    const clock = manualTimers();
    const t = rig("https://api.example.com/v1", clock.timers);
    const p = t.transport(REQ, new AbortController().signal);
    await tick();
    expect(clock.pendingMs()).toEqual([AI_NETWORK.firstByteTimeoutMs]);
    clock.fire();
    await expect(p).rejects.toMatchObject({ kind: "timeout" });
    expect(t.aborted).toEqual([t.requests[0]!.id]);
    expect(t.listeners.size).toBe(0);
  });

  it("a loopback or LAN endpoint waits longer for the first byte", async () => {
    for (const base of ["http://localhost:11434/v1", "http://192.168.1.5:11434/v1"]) {
      const clock = manualTimers();
      const t = rig(base, clock.timers);
      t.transport({ ...REQ, url: `${base}/m` }, new AbortController().signal).catch(
        () => undefined,
      );
      await tick();
      expect(clock.pendingMs(), base).toEqual([AI_NETWORK.localFirstByteTimeoutMs]);
    }
  });

  it("an idle stream fails the body with timeout, marked after output once text came", async () => {
    const clock = manualTimers();
    const t = rig("https://api.example.com/v1", clock.timers);
    const p = t.transport(REQ, new AbortController().signal);
    await tick();
    const id = t.requests[0]!.id;
    t.push({ id, t: "head", status: 200, headers: {} });
    const res = await p;
    t.push({ id, t: "chunk", text: "x" });
    expect(clock.pendingMs()).toEqual([AI_NETWORK.idleTimeoutMs]);
    clock.fire();
    const it = res.body[Symbol.asyncIterator]();
    expect((await it.next()).value).toBe("x");
    await expect(it.next()).rejects.toMatchObject({ kind: "timeout", afterOutput: true });
    expect(t.aborted).toEqual([id]);
    // Events after the timeout are ignored.
    t.push({ id, t: "chunk", text: "late" });
    t.push({ id, t: "end" });
    expect(clock.pendingMs()).toEqual([]);
  });

  it("restarts the idle wait on every chunk (thinking too) and uses the request's own waits", async () => {
    const clock = manualTimers();
    const t = rig("http://localhost:11434", clock.timers);
    const p = t.transport(
      {
        ...REQ,
        url: "http://localhost:11434/api/chat",
        timeouts: { firstByteMs: 7_000, idleMs: 5_000 },
      },
      new AbortController().signal,
    );
    await tick();
    expect(clock.pendingMs()).toEqual([7_000]);
    const id = t.requests[0]!.id;
    t.push({ id, t: "head", status: 200, headers: {} });
    const res = await p;
    const thinking = JSON.stringify({ message: { content: "", thinking: "hm" }, done: false });
    for (let i = 0; i < 3; i++) {
      t.push({ id, t: "chunk", text: `${thinking}\n` });
      expect(clock.pendingMs()).toEqual([5_000]);
    }
    clock.fire();
    const it = res.body[Symbol.asyncIterator]();
    for (let i = 0; i < 3; i++) await it.next();
    await expect(it.next()).rejects.toMatchObject({
      kind: "timeout",
      wait: { which: "idle", ms: 5_000 },
    });
  });

  it("an end clears the timer", async () => {
    const clock = manualTimers();
    const t = rig("https://api.example.com/v1", clock.timers);
    const p = t.transport(REQ, new AbortController().signal);
    await tick();
    const id = t.requests[0]!.id;
    t.push({ id, t: "head", status: 200, headers: {} });
    await p;
    t.push({ id, t: "end" });
    expect(clock.pendingMs()).toEqual([]);
    expect(t.aborted).toEqual([]);
  });

  it("an endpoint main did not admit at load asks for a reload", async () => {
    const t = rig();
    const ai = {
      ...t.ai,
      configure: () =>
        Promise.reject(new Error("Error invoking remote method: Error: not-admitted")),
    };
    const transport = createDesktopTransport(ai, () => "https://api.example.com/v1");
    await expect(transport(REQ, new AbortController().signal)).rejects.toMatchObject({
      kind: "config",
      message: expect.stringContaining("Reload") as string,
    });
  });

  it("a window whose opener is closed says to open it again from the main window, not to reload", async () => {
    const t = rig();
    const ai = {
      ...t.ai,
      declare: () => Promise.reject(new Error("Error invoking remote method: Error: opener-gone")),
      configure: () =>
        Promise.reject(new Error("Error invoking remote method: Error: not-admitted")),
    };
    await declareDesktopAiOrigins(ai, { ...newAiSettings(), enabled: true });
    const transport = createDesktopTransport(ai, () => "https://api.example.com/v1");
    await expect(transport(REQ, new AbortController().signal)).rejects.toMatchObject({
      kind: "config",
      message: expect.stringContaining("Open this window again from there") as string,
    });
  });
});

describe("startup declaration", () => {
  const provider = (over: Partial<AiProviderConfig>): AiProviderConfig => ({
    id: "p",
    name: "P",
    kind: "openai-compatible",
    preset: null,
    baseUrl: "https://api.example.com/v1",
    model: null,
    rememberKey: false,
    ...over,
  });

  it("declares the usable providers' origins while AI is on, and nothing while it is off", async () => {
    const providers = [
      provider({}),
      provider({ id: "q", baseUrl: "http://192.168.1.5:11434/v1" }),
      provider({ id: "r", baseUrl: "https://api.example.com/v2" }),
    ];
    const off = { ...newAiSettings(), providers };
    expect(desktopAiOrigins(off)).toEqual([]);
    const on = { ...off, enabled: true };
    expect(desktopAiOrigins(on)).toEqual(["http://192.168.1.5:11434", "https://api.example.com"]);

    const sent: (readonly string[])[] = [];
    const { api } = fakeDesktop();
    const ai = { ...api.ai, declare: (o: readonly string[]) => Promise.resolve(void sent.push(o)) };
    await declareDesktopAiOrigins(ai, on);
    await declareDesktopAiOrigins(ai, off); // once per page: the first declaration stands
    expect(sent).toEqual([["http://192.168.1.5:11434", "https://api.example.com"]]);
    expect(desktopNeedsReloadFor("https://api.example.com")).toBe(false);
    expect(desktopNeedsReloadFor("https://new.example.org")).toBe(true);
  });

  it("adds the web search server, and on an older shell leaves it out only when the providers fill its limit", () => {
    const web = { ...newAiSettings().web, enabled: true, mode: "endpoint" as const };
    const one = {
      ...newAiSettings(),
      enabled: true,
      providers: [provider({})],
      web: { ...web, endpoint: "https://search.example.net/search" },
    };
    expect(desktopAiOrigins(one)).toEqual([
      "https://api.example.com",
      "https://search.example.net",
    ]);
    expect(desktopAiOrigins(one, 7)).toEqual([
      "https://api.example.com",
      "https://search.example.net",
    ]);

    const full = {
      ...one,
      providers: Array.from({ length: AI_LIMITS.providers }, (_, i) =>
        provider({ id: `p${String(i)}`, baseUrl: `https://ai${String(i)}.example.com/v1` }),
      ),
    };
    expect(desktopAiOrigins(full)).toHaveLength(AI_LIMITS.providers + 1);
    expect(desktopAiOrigins(full, 7)).toHaveLength(AI_LIMITS.providers);
    expect(desktopAiOrigins(full, 7)).not.toContain("https://search.example.net");
  });
});
