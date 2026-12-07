// Over all AI handlers: the sender's window only, malformed arguments refused, and no reply or event carries a key.
import { describe, expect, it, vi } from "vitest";
import { AI_KEY_PLACEHOLDER, CHANNELS } from "@postapad/core";
import { createKeyRegistry } from "./keys";
import { registerAiIpc } from "./ipc";

const OFF_AGY = {
  enabled: false,
  available: false,
  name: null,
  version: null,
  checkedVersion: "",
  confirmed: false,
};
import type { AiFetch } from "./proxy";

vi.mock("electron", () => ({}));

const KEY = "sk-live-abcdefghijklmnop";
type Fn = (e: unknown, ...a: unknown[]) => unknown;

function setup() {
  const invoke = new Map<string, Fn>();
  const send = new Map<string, Fn>();
  const sent: { win: number; channel: string; payload: unknown }[] = [];
  const destroyedCbs = new Map<number, () => void>();
  const store = new Map<string, { k: string; origin: string }>();
  const keys = {
    has: (id: string) => store.has(id),
    set: (id: string, k: string, origin: string) => void store.set(id, { k, origin }),
    remove: (id: string) => void store.delete(id),
    read: (id: string, origin: string) => {
      const e = store.get(id);
      return e?.origin === origin ? e.k : null;
    },
  };
  const fetched: string[] = [];
  const fetchImpl: AiFetch = (u, init) => {
    fetched.push(u);
    const echoed = init.headers["x-api-key"] ?? "";
    return Promise.resolve({
      status: 401,
      headers: new Headers({ "x-echo": echoed }),
      body: {
        getReader: (() => {
          let done = false;
          return () => ({
            read: () => {
              if (done) return Promise.resolve({ done: true });
              done = true;
              return Promise.resolve({
                done: false,
                value: new TextEncoder().encode(`bad key ${echoed}`),
              });
            },
            cancel: () => Promise.resolve(),
          });
        })(),
      },
    });
  };
  const reject = (channel: string, rule: string): never => {
    throw new Error(`invalid-argument:${rule}:${channel}`);
  };
  registerAiIpc({
    handle: (c, fn) => void invoke.set(c, fn as Fn),
    listen: (c, fn) => void send.set(c, fn as Fn),
    reject,
    oneArg: (c, a) => (a.length === 1 ? a[0] : reject(c, "one-argument")),
    keys,
    fetch: fetchImpl,
    agy: {
      attach: () => ({
        run: () => undefined,
        abort: () => undefined,
        closeOwner: () => undefined,
        active: () => 0,
      }),
      status: () => Promise.resolve(OFF_AGY),
      choose: () => Promise.resolve(OFF_AGY),
      check: () => Promise.resolve(OFF_AGY),
      confirm: () => Promise.resolve(OFF_AGY),
    },
    log: { error: () => undefined },
  });
  const navigatedCbs = new Map<number, () => void>();
  const ev = (win: number) => ({
    sender: {
      id: win,
      send: (channel: string, payload: unknown) => sent.push({ win, channel, payload }),
      once: (_n: string, cb: () => void) => destroyedCbs.set(win, cb),
      on: (n: string, cb: () => void) => {
        if (n === "did-navigate") navigatedCbs.set(win, cb);
      },
    },
  });
  /** What the page does at startup: declares the origins it may reach. */
  const declare = (win: number, origins: string[] = ["https://api.example.com"]) =>
    invoke.get(CHANNELS.aiDeclare)!(ev(win), origins);
  return { invoke, send, sent, ev, destroyedCbs, navigatedCbs, declare, store, fetched };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const REQ = {
  id: 1,
  providerId: "p",
  method: "POST",
  url: "https://api.example.com/v1/messages",
  headers: { "x-api-key": AI_KEY_PLACEHOLDER },
  body: "{}",
};

describe("AI IPC", () => {
  it("no reply or pushed event of any handler contains the key", async () => {
    const s = setup();
    const replies: unknown[] = [];
    replies.push(await s.declare(1));
    replies.push(
      await s.invoke.get(CHANNELS.aiConfigure)!(s.ev(1), "p", "https://api.example.com/v1"),
    );
    replies.push(await s.invoke.get(CHANNELS.aiKeysSet)!(s.ev(1), "p", KEY));
    replies.push(await s.invoke.get(CHANNELS.aiKeysHas)!(s.ev(1), "p"));
    s.send.get(CHANNELS.aiRequest)!(s.ev(1), REQ);
    s.send.get(CHANNELS.aiRequest)!(s.ev(1), { ...REQ, id: 2, url: "https://evil.example.net/" });
    s.send.get(CHANNELS.aiRequest)!(s.ev(1), { ...REQ, id: 3, headers: { "x-api-key": KEY } });
    s.send.get(CHANNELS.aiAbort)!(s.ev(1), 3);
    await flush();
    replies.push(await s.invoke.get(CHANNELS.aiKeysRemove)!(s.ev(1), "p"));
    // Failing paths too: every error message is checked.
    for (const bad of [["p", "bad key"], ["P", KEY], ["p"]]) {
      try {
        await s.invoke.get(CHANNELS.aiKeysSet)!(s.ev(1), ...bad);
      } catch (err) {
        replies.push((err as Error).message);
      }
    }
    expect(s.sent.length).toBeGreaterThan(2);
    expect(JSON.stringify([replies, s.sent])).not.toContain(KEY);
    expect(s.sent.some((m) => JSON.stringify(m.payload).includes("[key]"))).toBe(true);
    expect([...s.invoke.keys(), ...s.send.keys()].sort()).toEqual(
      [
        CHANNELS.aiKeysHas,
        CHANNELS.aiKeysSet,
        CHANNELS.aiKeysRemove,
        CHANNELS.aiDeclare,
        CHANNELS.aiConfigure,
        CHANNELS.aiRequest,
        CHANNELS.aiAbort,
        CHANNELS.aiAgyStatus,
        CHANNELS.aiAgyChoose,
        CHANNELS.aiAgyCheck,
        CHANNELS.aiAgyConfirm,
        CHANNELS.aiAgyRun,
        CHANNELS.aiAgyAbort,
      ].sort(),
    );
  });

  it("events go only to the window that asked; another window cannot abort", async () => {
    const s = setup();
    s.store.set("p", { k: KEY, origin: "https://api.example.com" });
    await s.declare(1);
    await s.invoke.get(CHANNELS.aiConfigure)!(s.ev(1), "p", "https://api.example.com/v1");
    s.send.get(CHANNELS.aiRequest)!(s.ev(1), REQ);
    s.send.get(CHANNELS.aiAbort)!(s.ev(2), 1);
    await flush();
    expect(s.sent.length).toBeGreaterThan(0);
    expect(s.sent.every((m) => m.win === 1 && m.channel === CHANNELS.aiEvent)).toBe(true);
    expect(s.sent.map((m) => (m.payload as { t: string }).t)).toContain("end");
  });

  it("a key set for one base never leaves main for another base", async () => {
    const s = setup();
    await s.declare(1, ["https://api.example.com", "https://attacker.example.net"]);
    const configure = s.invoke.get(CHANNELS.aiConfigure)!;
    await configure(s.ev(1), "p", "https://api.example.com/v1");
    await s.invoke.get(CHANNELS.aiKeysSet)!(s.ev(1), "p", KEY);
    await configure(s.ev(1), "p", "https://attacker.example.net/v1");
    s.send.get(CHANNELS.aiRequest)!(s.ev(1), {
      ...REQ,
      url: "https://attacker.example.net/v1/messages",
    });
    await flush();
    expect(s.fetched).toEqual([]);
    expect(s.sent.map((m) => m.payload)).toEqual([
      expect.objectContaining({ t: "error", kind: "auth" }),
    ]);
    // Setting the key again binds it to the new base.
    await s.invoke.get(CHANNELS.aiKeysSet)!(s.ev(1), "p", KEY);
    s.send.get(CHANNELS.aiRequest)!(s.ev(1), {
      ...REQ,
      id: 2,
      url: "https://attacker.example.net/v1/messages",
    });
    await flush();
    expect(s.fetched).toEqual(["https://attacker.example.net/v1/messages"]);
  });

  it("refuses to store a key for a provider with no configured base", async () => {
    const s = setup();
    expect(() => s.invoke.get(CHANNELS.aiKeysSet)!(s.ev(1), "p", KEY)).toThrow("not-configured");
    expect(s.store.size).toBe(0);
  });

  it("a destroyed window stops receiving events", async () => {
    const s = setup();
    s.store.set("p", { k: KEY, origin: "https://api.example.com" });
    await s.declare(1);
    await s.invoke.get(CHANNELS.aiConfigure)!(s.ev(1), "p", "https://api.example.com/v1");
    s.send.get(CHANNELS.aiRequest)!(s.ev(1), REQ);
    s.destroyedCbs.get(1)!();
    await flush();
    expect(s.sent).toEqual([]);
  });

  it("without a declaration, or with an empty one (AI off), nothing is configured or fetched", async () => {
    const s = setup();
    s.store.set("p", { k: KEY, origin: "https://api.example.com" });
    const configure = s.invoke.get(CHANNELS.aiConfigure)!;
    expect(() => configure(s.ev(1), "p", "https://api.example.com/v1")).toThrow("not-admitted");
    await s.declare(2, []);
    expect(() => configure(s.ev(2), "p", "https://api.example.com/v1")).toThrow("not-admitted");
    s.send.get(CHANNELS.aiRequest)!(s.ev(1), REQ);
    s.send.get(CHANNELS.aiRequest)!(s.ev(2), REQ);
    await flush();
    expect(s.fetched).toEqual([]);
    expect(s.sent.every((m) => (m.payload as { t: string }).t === "error")).toBe(true);
  });

  it("a later script cannot widen the declaration; a new page (did-navigate) declares again", async () => {
    const s = setup();
    await s.declare(1);
    expect(() => s.declare(1, ["https://evil.example.net"])).toThrow(
      "invalid-argument:already-declared",
    );
    const configure = s.invoke.get(CHANNELS.aiConfigure)!;
    expect(() => configure(s.ev(1), "p", "https://evil.example.net/v1")).toThrow("not-admitted");
    // A navigation that commits a new page drops the old declaration.
    s.navigatedCbs.get(1)!();
    await s.declare(1, ["https://evil.example.net"]);
    expect(configure(s.ev(1), "p", "https://evil.example.net/v1")).toBeUndefined();
  });

  it("refuses malformed requests without a socket", async () => {
    const s = setup();
    for (const bad of [
      null,
      {},
      { ...REQ, extra: 1 },
      { ...REQ, method: "DELETE" },
      { ...REQ, headers: { "a b": "c" } },
      { ...REQ, headers: { a: "x\r\ny" } },
      { ...REQ, body: 5 },
      { ...REQ, method: "GET" },
    ]) {
      s.send.get(CHANNELS.aiRequest)!(s.ev(1), bad);
    }
    await flush();
    expect(s.sent.every((m) => (m.payload as { t: string }).t === "error")).toBe(true);
  });
});

describe("registry with the IPC", () => {
  it("compiles with the real registry type", () => {
    expect(typeof createKeyRegistry).toBe("function");
  });
});
