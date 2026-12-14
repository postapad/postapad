// The preload's webLayer, dialogs and plugins groups: frozen, one fixed channel per member, arguments copied into plain
// values.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CHANNELS, type PostapadDesktop } from "@postapad/core";

type Listener = (e: unknown, payload: unknown) => void;

const h = vi.hoisted(() => ({
  exposed: new Map<string, unknown>(),
  sent: [] as { channel: string; args: unknown[] }[],
  invoked: [] as { channel: string; args: unknown[] }[],
  listeners: new Map<string, Listener[]>(),
}));

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: unknown) => h.exposed.set(name, api),
  },
  ipcRenderer: {
    sendSync: () => ({ shellApi: 4, os: "windows" }),
    send: (channel: string, ...args: unknown[]) => h.sent.push({ channel, args }),
    invoke: (channel: string, ...args: unknown[]) => {
      h.invoked.push({ channel, args });
      return Promise.resolve();
    },
    on: (channel: string, fn: Listener) => {
      h.listeners.set(channel, [...(h.listeners.get(channel) ?? []), fn]);
    },
  },
}));

let api: PostapadDesktop;
beforeAll(async () => {
  await import("./index");
  api = h.exposed.get("postapadDesktop") as PostapadDesktop;
});

function web(): NonNullable<PostapadDesktop["webLayer"]> {
  if (!api.webLayer) throw new Error("webLayer missing");
  return api.webLayer;
}

describe("preload webLayer", () => {
  it("is exposed and frozen", () => {
    expect(Object.isFrozen(api)).toBe(true);
    expect(Object.isFrozen(web())).toBe(true);
    expect(Object.keys(web()).sort()).toEqual(
      [
        "apply",
        "applyAnyway",
        "bootFailed",
        "booted",
        "cancel",
        "download",
        "onPrepare",
        "onState",
        "prepared",
        "state",
      ].sort(),
    );
  });

  it("invokes one fixed channel per call, with no arguments", async () => {
    h.invoked.length = 0;
    const w = web();
    await w.state();
    await w.download();
    await w.cancel();
    await w.apply();
    await w.applyAnyway();
    expect(h.invoked).toEqual([
      { channel: CHANNELS.webState, args: [] },
      { channel: CHANNELS.webDownload, args: [] },
      { channel: CHANNELS.webCancel, args: [] },
      { channel: CHANNELS.webApply, args: [] },
      { channel: CHANNELS.webApplyAnyway, args: [] },
    ]);
  });

  it("copies the token and ids into strings (null stays null)", () => {
    h.sent.length = 0;
    const w = web();
    const sneaky = { toString: () => "0123456789abcdef" } as unknown as string;
    w.prepared(sneaky);
    w.booted(null);
    w.booted(42 as unknown as string);
    w.bootFailed("1.2.3+0123456789ab");
    w.bootFailed(null);
    expect(h.sent).toEqual([
      { channel: CHANNELS.webPrepared, args: ["0123456789abcdef"] },
      { channel: CHANNELS.webBooted, args: [null] },
      { channel: CHANNELS.webBooted, args: ["42"] },
      { channel: CHANNELS.webBootFailed, args: ["1.2.3+0123456789ab"] },
      { channel: CHANNELS.webBootFailed, args: [null] },
    ]);
    expect(typeof h.sent[0]?.args[0]).toBe("string");
  });

  it("hands state and prepare callbacks only the payload", () => {
    const states: unknown[] = [];
    const tokens: unknown[] = [];
    const off = web().onState((s) => states.push(s));
    web().onPrepare((t) => tokens.push(t));
    const state = { state: "idle", running: { id: null, version: "1.0.0", source: "embedded" } };
    for (const fn of h.listeners.get(CHANNELS.webChanged) ?? []) fn({ sender: "ipc" }, state);
    for (const fn of h.listeners.get(CHANNELS.webPrepare) ?? []) fn({ sender: "ipc" }, "abc");
    off();
    for (const fn of h.listeners.get(CHANNELS.webChanged) ?? []) fn({}, state);
    expect(states).toEqual([state]);
    expect(tokens).toEqual(["abc"]);
  });
});

describe("preload dialogs", () => {
  const dialogs = (): NonNullable<PostapadDesktop["dialogs"]> => {
    if (!api.dialogs) throw new Error("dialogs missing");
    return api.dialogs;
  };

  it("is exposed and frozen", () => {
    expect(Object.isFrozen(dialogs())).toBe(true);
    expect(Object.keys(dialogs()).sort()).toEqual(["answer", "onAsk"]);
  });

  it("tells main the page listens, and hands the callback only the question", () => {
    h.sent.length = 0;
    const got: unknown[] = [];
    const off = dialogs().onAsk((q) => got.push(q));
    expect(h.sent).toEqual([{ channel: CHANNELS.dialogReady, args: [] }]);
    const q = {
      id: 1,
      type: "error",
      message: "m",
      detail: "",
      buttons: ["OK"],
      defaultId: 0,
      cancelId: 0,
    };
    for (const fn of h.listeners.get(CHANNELS.dialogAsk) ?? []) fn({ sender: "ipc" }, q);
    off();
    expect(got).toEqual([q]);
  });

  it("keeps a notice that arrives while nobody listens, and hands it to the next subscriber", () => {
    const q = {
      id: 2,
      type: "error",
      message: "held",
      detail: "",
      buttons: ["OK"],
      defaultId: 0,
      cancelId: 0,
    };
    // Listened for from the start (before any onAsk): exactly one internal listener.
    expect(h.listeners.get(CHANNELS.dialogAsk)?.length).toBe(1);
    for (const fn of h.listeners.get(CHANNELS.dialogAsk) ?? []) fn({}, q);
    const got: unknown[] = [];
    const off = dialogs().onAsk((x) => got.push(x));
    expect(got).toEqual([q]);
    off();
  });

  it("copies the answer into numbers", () => {
    h.sent.length = 0;
    dialogs().answer({ valueOf: () => 3 } as unknown as number, "1" as unknown as number);
    expect(h.sent).toEqual([{ channel: CHANNELS.dialogAnswer, args: [3, 1] }]);
  });
});

describe("preload plugins", () => {
  const plugins = (): NonNullable<PostapadDesktop["plugins"]> => {
    if (!api.plugins) throw new Error("plugins missing");
    return api.plugins;
  };

  it("is exposed and frozen, with exactly its four members", () => {
    expect(Object.isFrozen(plugins())).toBe(true);
    expect(Object.keys(plugins()).sort()).toEqual([
      "declareNet",
      "downloadFromUrl",
      "narrowNet",
      "requestNet",
    ]);
  });

  it("sends fresh strings on its own channels", async () => {
    h.invoked.length = 0;
    const tricky = { toString: () => "https://b.example" };
    await plugins().declareNet(["https://a.example", tricky as unknown as string]);
    await plugins().downloadFromUrl({ toString: () => "https://a.example/p" } as unknown as string);
    expect(h.invoked).toEqual([
      { channel: CHANNELS.pluginsDeclareNet, args: [["https://a.example", "https://b.example"]] },
      { channel: CHANNELS.pluginsDownload, args: ["https://a.example/p"] },
    ]);
    expect(typeof (h.invoked[0]?.args[0] as unknown[])[1]).toBe("string");
  });

  it("sends a grant request as a fresh plain object and narrowing as fresh strings", async () => {
    h.invoked.length = 0;
    const s = (v: string) => ({ toString: () => v }) as unknown as string;
    const req = {
      origin: s("https://a.example"),
      plugin: s("P"),
      label: s("L"),
      replaces: null,
      kind: s("slot") as "slot",
      extra: "dropped",
    };
    await plugins().requestNet?.(req);
    await plugins().narrowNet?.([s("https://a.example")]);
    expect(h.invoked).toEqual([
      {
        channel: CHANNELS.pluginsRequestNet,
        args: [
          { origin: "https://a.example", plugin: "P", label: "L", replaces: null, kind: "slot" },
        ],
      },
      { channel: CHANNELS.pluginsNarrowNet, args: [["https://a.example"]] },
    ]);
  });
});
