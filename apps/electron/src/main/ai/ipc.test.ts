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

function setup(openers: Record<number, number> = {}) {
  const agyClosed: number[] = [];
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
  const ai = registerAiIpc({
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
        closeOwner: (o: number) => void agyClosed.push(o),
        active: () => 0,
      }),
      status: () => Promise.resolve(OFF_AGY),
      choose: () => Promise.resolve(OFF_AGY),
      check: () => Promise.resolve(OFF_AGY),
      confirm: () => Promise.resolve(OFF_AGY),
    },
    log: { error: () => undefined },
    openerOf: (o) => openers[o] ?? null,
  });
  /** Window events main listens to, by `<window>:<event>`. */
  const windowCbs = new Map<string, (details?: unknown) => void>();
  /** A message from window `win`; `frame` names the frame's process (a reload after a process swap has another). */
  const ev = (win: number, frame = 1) => ({
    senderFrame: { processId: frame, routingId: 1 },
    sender: {
      id: win,
      send: (channel: string, payload: unknown) => sent.push({ win, channel, payload }),
      once: (_n: string, cb: () => void) => destroyedCbs.set(win, cb),
      on: (n: string, cb: (details?: unknown) => void) => void windowCbs.set(`${win}:${n}`, cb),
    },
  });
  /** A window event as Electron would emit it; nothing happens when main does not listen to it. */
  const fire = (win: number, name: string, details?: unknown) =>
    windowCbs.get(`${win}:${name}`)?.(details);
  /** The preload's boot message of a new document in the window (always its first IPC message). */
  const boot = (win: number, trusted = true, frame = 1) => ai.pageStarted(ev(win, frame), trusted);
  const booted = new Set<number>();
  /** What the page does at startup: declares the origins it may reach (after its boot message, once per window). */
  const declare = (win: number, origins: string[] = ["https://api.example.com"]) => {
    if (!booted.has(win)) boot(win);
    booted.add(win);
    return invoke.get(CHANNELS.aiDeclare)!(ev(win), origins);
  };
  return { invoke, send, sent, ev, destroyedCbs, fire, boot, declare, store, fetched, agyClosed };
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

  it("a later script cannot widen the declaration; a new page (its boot message) declares again", async () => {
    const s = setup();
    await s.declare(1);
    expect(() => s.declare(1, ["https://evil.example.net"])).toThrow(
      "invalid-argument:already-declared",
    );
    const configure = s.invoke.get(CHANNELS.aiConfigure)!;
    expect(() => configure(s.ev(1), "p", "https://evil.example.net/v1")).toThrow("not-admitted");
    // The next document's preload sends its boot message before any page script: the old declaration is gone.
    s.boot(1);
    expect(() => configure(s.ev(1), "p", "https://api.example.com/v1")).toThrow("not-admitted");
    await s.declare(1, ["https://evil.example.net"]);
    expect(configure(s.ev(1), "p", "https://evil.example.net/v1")).toBeUndefined();
  });

  it("navigation events never change the declaration, in either order against the new page's first messages", () => {
    // Electron may report the commit (did-navigate) before or after the new page's boot message and declaration:
    // both orders must leave the new page with exactly its own start-up declaration, so nothing depends on timing.
    const MAIN = { isMainFrame: true, isSameDocument: false };
    const orders: string[][] = [
      ["start-nav", "did-navigate", "boot", "declare", "late-declare"],
      ["start-nav", "boot", "did-navigate", "declare", "late-declare"],
      ["start-nav", "boot", "declare", "did-navigate", "late-declare"],
    ];
    for (const order of orders) {
      const s = setup();
      const configure = s.invoke.get(CHANNELS.aiConfigure)!;
      s.boot(1);
      s.invoke.get(CHANNELS.aiDeclare)!(s.ev(1), ["https://old.example.org"]);
      const results: string[] = [];
      for (const step of order) {
        if (step === "start-nav") s.fire(1, "did-start-navigation", MAIN);
        if (step === "did-navigate") s.fire(1, "did-navigate");
        if (step === "boot") s.boot(1);
        const tryDeclare = (origins: string[]) => {
          try {
            s.invoke.get(CHANNELS.aiDeclare)!(s.ev(1), origins);
            results.push("ok");
          } catch (err) {
            results.push((err as Error).message);
          }
        };
        if (step === "declare") tryDeclare(["https://api.example.com"]);
        if (step === "late-declare") tryDeclare(["https://evil.example.net"]);
      }
      const label = order.join(" > ");
      expect(results, label).toEqual([
        "ok",
        `invalid-argument:already-declared:${CHANNELS.aiDeclare}`,
      ]);
      expect(configure(s.ev(1), "p", "https://api.example.com/v1"), label).toBeUndefined();
      for (const other of ["https://old.example.org/v1", "https://evil.example.net/v1"])
        expect(() => configure(s.ev(1), "p", other), label).toThrow("not-admitted");
    }
  });

  it("a navigation that starts and is then blocked keeps the old page's declaration", async () => {
    const s = setup();
    await s.declare(1);
    s.fire(1, "did-start-navigation", { isMainFrame: true, isSameDocument: false });
    const configure = s.invoke.get(CHANNELS.aiConfigure)!;
    expect(configure(s.ev(1), "p", "https://api.example.com/v1")).toBeUndefined();
    expect(() => s.declare(1, ["https://evil.example.net"])).toThrow("already-declared");
  });

  it("nothing can be declared without a boot message, after a refused boot or after the renderer is gone", async () => {
    const s = setup();
    const declare = (win: number) => () =>
      s.invoke.get(CHANNELS.aiDeclare)!(s.ev(win), ["https://evil.example.net"]);
    expect(declare(1)).toThrow("invalid-argument:not-started");
    s.boot(2, false); // a boot from a sender the IPC layer refused (not the app origin)
    expect(declare(2)).toThrow("invalid-argument:not-started");
    expect(s.agyClosed).toContain(2);
    await s.declare(3);
    s.fire(3, "render-process-gone");
    expect(() =>
      s.invoke.get(CHANNELS.aiConfigure)!(s.ev(3), "p", "https://api.example.com/v1"),
    ).toThrow("not-admitted");
    expect(declare(3)).toThrow("invalid-argument:not-started");
    s.boot(3); // the reloaded page
    expect(declare(3)()).toBeUndefined();
  });

  it("after a process swap only the new document's frame counts; the old one's late messages are refused", async () => {
    const s = setup();
    s.store.set("p", { k: KEY, origin: "https://api.example.com" });
    s.boot(1, true, 1);
    s.boot(1, true, 2); // the reloaded page booted in a new process while the old document still unloads
    const declare = (frame: number, origins: string[]) => () =>
      s.invoke.get(CHANNELS.aiDeclare)!(s.ev(1, frame), origins);
    expect(declare(1, ["https://evil.example.net"])).toThrow("invalid-argument:not-started");
    expect(declare(2, ["https://api.example.com"])()).toBeUndefined();
    const configure = s.invoke.get(CHANNELS.aiConfigure)!;
    expect(() => configure(s.ev(1, 1), "p", "https://api.example.com/v1")).toThrow("not-admitted");
    expect(configure(s.ev(1, 2), "p", "https://api.example.com/v1")).toBeUndefined();
    expect(() => s.invoke.get(CHANNELS.aiKeysSet)!(s.ev(1, 1), "p", KEY)).toThrow("not-configured");
    s.send.get(CHANNELS.aiRequest)!(s.ev(1, 1), REQ);
    await flush();
    expect(s.fetched).toEqual([]);
    expect(s.sent.map((m) => m.payload)).toEqual([expect.objectContaining({ t: "error" })]);
  });

  it("a popup reaches at most the origins its opener declared", async () => {
    const s = setup({ 2: 1, 3: 1, 4: 99 });
    await s.declare(1, ["https://api.example.com", "https://b.example.org"]);
    // The opener scripts its popup before (or instead of) the popup's own start-up code.
    await s.declare(2, ["https://api.example.com", "https://evil.example.net"]);
    const configure = s.invoke.get(CHANNELS.aiConfigure)!;
    expect(configure(s.ev(2), "p", "https://api.example.com/v1")).toBeUndefined();
    expect(() => configure(s.ev(2), "q", "https://evil.example.net/v1")).toThrow("not-admitted");
    // A popup whose opener is unknown or closed reaches nothing.
    expect(() => s.declare(4, ["https://api.example.com"])).toThrow("opener-gone");
    expect(() => configure(s.ev(4), "p", "https://api.example.com/v1")).toThrow("not-admitted");
    s.destroyedCbs.get(1)!();
    expect(() => s.declare(3, ["https://api.example.com"])).toThrow("opener-gone");
    expect(() => configure(s.ev(3), "p", "https://api.example.com/v1")).toThrow("not-admitted");
  });

  it("a popup that declares before its rebooted opener gets the opener's later declaration, in either order", async () => {
    for (const popupFirst of [true, false]) {
      const s = setup({ 2: 1 });
      await s.declare(1, ["https://old.example.org"]);
      s.boot(1); // main and popups reload together (an update): the opener's page started again
      s.boot(2);
      const declare = (win: number, origins: string[]) =>
        s.invoke.get(CHANNELS.aiDeclare)!(s.ev(win), origins) as Promise<void> | undefined;
      const opener = ["https://api.example.com", "https://b.example.org"];
      const popup = ["https://api.example.com", "https://old.example.org"];
      let answer: Promise<void> | undefined;
      if (popupFirst) {
        answer = declare(2, popup);
        expect(answer).toBeInstanceOf(Promise); // waits for the opener; no timer decides
        expect(() => declare(2, ["https://evil.example.net"])).toThrow("already-declared");
        declare(1, opener);
      } else {
        declare(1, opener);
        answer = declare(2, popup);
      }
      await answer;
      const configure = s.invoke.get(CHANNELS.aiConfigure)!;
      expect(configure(s.ev(2), "p", "https://api.example.com/v1")).toBeUndefined();
      expect(() => configure(s.ev(2), "q", "https://old.example.org/v1")).toThrow("not-admitted");
    }
  });

  it("a chain of popups (main > groups > note) reloading together resolves the same in every declare order", async () => {
    const MAIN = ["https://a.example.com", "https://b.example.com"];
    const GROUPS = ["https://a.example.com", "https://b.example.com", "https://evil.example.net"];
    const NOTE = ["https://a.example.com", "https://evil.example.net"];
    const lists: Record<number, string[]> = { 1: MAIN, 2: GROUPS, 3: NOTE };
    const orders = [
      [1, 2, 3],
      [1, 3, 2],
      [2, 1, 3],
      [2, 3, 1],
      [3, 1, 2],
      [3, 2, 1],
    ];
    for (const order of orders) {
      const s = setup({ 2: 1, 3: 2 });
      for (const w of [1, 2, 3]) s.boot(w);
      const answers = order.map((w) =>
        Promise.resolve(s.invoke.get(CHANNELS.aiDeclare)!(s.ev(w), lists[w])),
      );
      await Promise.all(answers);
      const configure = s.invoke.get(CHANNELS.aiConfigure)!;
      const label = order.join(" > ");
      for (const w of [1, 2, 3]) {
        expect(
          configure(s.ev(w), "p", "https://a.example.com/v1"),
          `${label} ${w}`,
        ).toBeUndefined();
        expect(
          () => configure(s.ev(w), "q", "https://evil.example.net/v1"),
          `${label} ${w}`,
        ).toThrow("not-admitted");
      }
      // The note window never gets more than the groups window, which never gets more than main.
      expect(configure(s.ev(2), "r", "https://b.example.com/v1"), label).toBeUndefined();
      expect(() => configure(s.ev(3), "r", "https://b.example.com/v1"), label).toThrow(
        "not-admitted",
      );
    }
  });

  it("a popup waiting for its opener is refused as opener-gone when the opener goes", async () => {
    for (const gone of ["destroyed", "render-process-gone", "untrusted-boot"]) {
      const s = setup({ 2: 1 });
      await s.declare(1);
      s.boot(1);
      s.boot(2);
      const answer = s.invoke.get(CHANNELS.aiDeclare)!(s.ev(2), ["https://api.example.com"]);
      if (gone === "destroyed") s.destroyedCbs.get(1)!();
      else if (gone === "render-process-gone") s.fire(1, "render-process-gone");
      else s.boot(1, false);
      await expect(answer, gone).rejects.toThrow("opener-gone");
      expect(() =>
        s.invoke.get(CHANNELS.aiConfigure)!(s.ev(2), "p", "https://api.example.com/v1"),
      ).toThrow("not-admitted");
      // Locked: a later script in the popup cannot declare instead.
      expect(() =>
        s.invoke.get(CHANNELS.aiDeclare)!(s.ev(2), ["https://evil.example.net"]),
      ).toThrow("already-declared");
    }
    // An opener already closed when the popup declares: the same refusal at once.
    const s = setup({ 2: 1 });
    s.boot(2);
    expect(() => s.invoke.get(CHANNELS.aiDeclare)!(s.ev(2), ["https://api.example.com"])).toThrow(
      "opener-gone",
    );
  });

  it("keys.remove and a CLI run are accepted only from the page's own frame", async () => {
    const s = setup();
    s.store.set("p", { k: KEY, origin: "https://api.example.com" });
    s.boot(1, true, 2);
    expect(() => s.invoke.get(CHANNELS.aiKeysRemove)!(s.ev(1, 1), "p")).toThrow("not-started");
    expect(s.store.has("p")).toBe(true);
    s.send.get(CHANNELS.aiAgyRun)!(s.ev(1, 1), { id: 5, prompt: "hi" });
    expect(s.sent.map((m) => m.payload)).toEqual([
      expect.objectContaining({ id: 5, t: "error", kind: "config" }),
    ]);
    s.invoke.get(CHANNELS.aiKeysRemove)!(s.ev(1, 2), "p");
    expect(s.store.has("p")).toBe(false);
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
