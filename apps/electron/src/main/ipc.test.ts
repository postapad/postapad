// Pins the IPC validation table of docs/DESKTOP.md to the code: the registered channels are exactly the
// documented ones, and every handler refuses a foreign sender and malformed arguments before doing anything.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CHANNEL_KINDS, CHANNELS } from "@postapad/core";

const OFF_AGY = {
  enabled: false,
  available: false,
  name: null,
  version: null,
  checkedVersion: "",
  confirmed: false,
};
import { registerIpc } from "./ipc";
import { createPluginNet } from "./plugins";

type Handler = (e: unknown, ...args: unknown[]) => unknown;

const h = vi.hoisted(() => ({
  invoke: new Map<string, Handler>(),
  on: new Map<string, Handler>(),
  openExternal: vi.fn(() => Promise.resolve()),
  showSaveDialog: vi.fn(() => Promise.resolve({ canceled: true, filePath: "" })),
  win: {
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    isAlwaysOnTop: () => false,
    setTitleBarOverlay: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler) => h.invoke.set(channel, fn),
    on: (channel: string, fn: Handler) => h.on.set(channel, fn),
  },
  app: { getVersion: () => "0.0.0", getPath: () => "documents" },
  BrowserWindow: { fromWebContents: () => h.win },
  dialog: { showSaveDialog: h.showSaveDialog },
  shell: { openExternal: h.openExternal },
}));

const KNOWN_WINDOW = 7;
const NOTE_ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CONNECT = {
  owner: "octo",
  name: "notes",
  branch: null,
  token: "github_pat_" + "A".repeat(40),
  remember: true,
};

const NET_REQ = {
  origin: "https://b.example",
  plugin: "Weather",
  label: "Forecasts",
  replaces: null,
  kind: "slot",
};

interface RigOptions {
  /** The opener of a window (null: the main window). */
  openerOf?: (id: number) => number | null;
  /** The plugin package download main would make after asking the user. */
  download?: (windowId: number, url: unknown) => Promise<unknown>;
  /** The user's answer to main's grant dialog (default: yes). */
  askNet?: (windowId: number, req: unknown) => Promise<boolean>;
}

/** Every effect a handler can have; a refused call must leave all of them untouched. */
function rig(opts: RigOptions = {}) {
  const calls: string[] = [];
  const spy =
    <T>(name: string, value: T) =>
    (): T => {
      calls.push(name);
      return value;
    };
  const vault = { id: "v1", name: "Notes", available: true };
  const boundary = {
    open: spy("open", Promise.resolve({ conn: 1, epoch: 1, hello: {} })),
    request: spy("request", undefined),
    cancel: spy("cancel", undefined),
    close: spy("close", Promise.resolve()),
    sidecarInfo: () => null,
    vault: {
      current: spy("vault.current", Promise.resolve(vault)),
      recent: spy("vault.recent", Promise.resolve([vault])),
      choose: spy("vault.choose", Promise.resolve(vault)),
      openDefault: spy("vault.openDefault", Promise.resolve(vault)),
      open: spy("vault.open", Promise.resolve(vault)),
      forget: spy("vault.forget", Promise.resolve()),
      reveal: spy("vault.reveal", Promise.resolve()),
    },
  };
  const updater = {
    check: spy("update.check", Promise.resolve({ state: "none" })),
    download: spy("update.download", Promise.resolve()),
    state: () => ({ state: "idle" }),
  };
  const github = {
    status: spy("github.status", Promise.resolve({ target: null })),
    connect: spy("github.connect", Promise.resolve({ ok: false, error: {} })),
    disconnect: spy("github.disconnect", Promise.resolve()),
    request: spy("github.request", Promise.resolve({ ok: true, value: null })),
  };
  const webLayer = {
    state: spy("web.state", {
      state: "idle",
      running: { id: null, version: "1.0.0", source: "embedded" },
    }),
    download: spy("web.download", Promise.resolve()),
    cancel: spy("web.cancel", Promise.resolve()),
    apply: spy("web.apply", Promise.resolve()),
    applyAnyway: spy("web.applyAnyway", undefined),
    prepared: (w: number, token: string) => calls.push(`web.prepared ${w} ${token}`),
    booted: (w: number, id: string | null) => calls.push(`web.booted ${w} ${id}`),
    bootFailed: (w: number, id: string | null) => calls.push(`web.bootFailed ${w} ${id}`),
  };
  const errors: { event: string; rule: unknown }[] = [];
  const net = createPluginNet();
  const plugins = {
    net: {
      ...net,
      declare: (...a: Parameters<typeof net.declare>) => {
        const res = net.declare(...a);
        if (res === "ok") calls.push(`plugins.declare ${JSON.stringify(a[3])}`);
        return res;
      },
    },
    askNet: (windowId: number, req: unknown) => {
      calls.push(`plugins.askNet ${windowId} ${JSON.stringify(req)}`);
      return opts.askNet ? opts.askNet(windowId, req) : Promise.resolve(true);
    },
    download: (windowId: number, url: unknown) => {
      calls.push(`plugins.download ${windowId} ${String(url)}`);
      return opts.download
        ? opts.download(windowId, url)
        : Promise.resolve({ ok: false, error: "cancelled" });
    },
  };
  registerIpc({
    openerOf: opts.openerOf ?? (() => null),
    log: {
      info: () => undefined,
      error: (event, fields) => errors.push({ event, rule: fields?.rule }),
      setVault: () => undefined,
    },
    boundary: boundary as never,
    windows: new Map([[KNOWN_WINDOW, {} as never]]),
    webVersion: () => "1.0.0",
    updater: updater as never,
    aiKeys: {
      has: spy("ai.has", false),
      set: spy("ai.set", undefined),
      remove: spy("ai.remove", undefined),
      read: spy("ai.read", null),
    },
    aiFetch: () => Promise.reject(new Error("no network in tests")),
    aiAgy: {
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
    webLayer: webLayer as never,
    filesReady: spy("filesReady", undefined),
    github: github as never,
    syncState: { call: spy("syncState.call", Promise.resolve(null)) } as never,
    dialogs: {
      ready: (w: number) => calls.push(`dialogs.ready ${w}`),
      answer: (w: number, id: number, index: number) => {
        calls.push(`dialogs.answer ${w} ${id} ${index}`);
        return true;
      },
    },
    plugins: plugins as never,
    remoteAccess: {
      state: spy("remote.state", Promise.resolve({ running: false })),
      start: (config: unknown) => {
        calls.push(`remote.start ${JSON.stringify(config)}`);
        return Promise.resolve({ running: true });
      },
      stop: spy("remote.stop", Promise.resolve({ running: false })),
      admin: (method: string, params: unknown) => {
        calls.push(`remote.admin ${method} ${JSON.stringify(params)}`);
        return Promise.resolve({ ok: true, value: [] });
      },
      peer: (call: unknown) => {
        calls.push(`remote.peer ${JSON.stringify(call)}`);
        return Promise.resolve({ ok: true, value: {} });
      },
    } as never,
  });
  return { calls, errors, net };
}

interface FakeEvent {
  senderFrame: { url: string; processId: number; routingId: number } | null;
  sender: {
    id: number;
    mainFrame: unknown;
    send: (channel: string, payload: unknown) => void;
    once: () => void;
    on: () => void;
  };
  returnValue?: unknown;
  sent: { channel: string; payload: unknown }[];
}

function event(
  opts: {
    url?: string;
    subframe?: boolean;
    windowId?: number;
    noFrame?: boolean;
    frameId?: number;
  } = {},
): FakeEvent {
  const top = { url: opts.url ?? "app://postapad/", processId: 1, routingId: opts.frameId ?? 1 };
  const sent: FakeEvent["sent"] = [];
  return {
    senderFrame: opts.noFrame
      ? null
      : opts.subframe
        ? { url: top.url, processId: 1, routingId: 2 }
        : top,
    sender: {
      id: opts.windowId ?? KNOWN_WINDOW,
      mainFrame: top,
      send: (channel, payload) => sent.push({ channel, payload }),
      once: () => undefined,
      on: () => undefined,
    },
    sent,
  };
}

/** Calls a channel the way Electron would; invoke handlers may throw or return a promise. */
async function call(
  channel: string,
  e: FakeEvent,
  args: unknown[],
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const fn = h.invoke.get(channel) ?? h.on.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  try {
    return { ok: true, value: await fn(e, ...args) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

// ---- the documented table ----------------------------------------------------------------------------------

const DOC = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "docs", "DESKTOP.md"),
  "utf8",
);

/** Rows `| \`pp:…\` | kind | …` between `<!-- name:start -->` and `<!-- name:end -->`. */
function documented(name: string): Map<string, string> {
  const start = DOC.indexOf(`<!-- ${name}:start -->`);
  const end = DOC.indexOf(`<!-- ${name}:end -->`);
  if (start < 0 || end < start) throw new Error(`docs/DESKTOP.md has no ${name} table`);
  const rows = new Map<string, string>();
  for (const line of DOC.slice(start, end).split("\n")) {
    const m = /^\|\s*`(pp:[a-z:-]+)`\s*\|\s*([a-z]+)\s*\|/.exec(line);
    if (m?.[1] && m[2]) rows.set(m[1], m[2]);
  }
  return rows;
}

const kindOf = new Map<string, string>(
  (Object.keys(CHANNELS) as (keyof typeof CHANNELS)[]).map((k) => [CHANNELS[k], CHANNEL_KINDS[k]]),
);

const AI_REQ = {
  id: 1,
  providerId: "p",
  method: "POST",
  url: "https://api.example.com/v1/x",
  headers: {},
  body: null,
};

/** Bad argument lists per registered channel. Every registered channel must have at least one. */
const MALFORMED: Record<string, unknown[][]> = {
  [CHANNELS.boot]: [["x"]],
  [CHANNELS.info]: [[1]],
  [CHANNELS.vaultCurrent]: [[1]],
  [CHANNELS.vaultRecent]: [["x"]],
  [CHANNELS.vaultChoose]: [["C:\\Users"]],
  [CHANNELS.vaultDefault]: [[{}]],
  [CHANNELS.vaultOpen]: [[], [1], [""], ["../x"], ["a".repeat(65)], ["C:\\vault"], ["v1", "extra"]],
  [CHANNELS.vaultForget]: [[], [null], ["a/b"], ["v1", "v2"]],
  [CHANNELS.vaultReveal]: [[""], ["C:\\x.md"], ["not-a-ulid"], [123], [NOTE_ID, "extra"]],
  [CHANNELS.remoteState]: [[1]],
  [CHANNELS.remoteStop]: [["now"]],
  [CHANNELS.remoteStart]: [
    [],
    [null],
    [{ bind: "loopback" }],
    [{ bind: "everywhere", port: 8787 }],
    [{ bind: "loopback", port: 80 }],
    [{ bind: "loopback", port: 8787, host: "0.0.0.0" }],
    [{ bind: "loopback", port: 8787 }, "extra"],
  ],
  [CHANNELS.remoteAdmin]: [
    [],
    [{ method: "purge", params: {} }],
    [{ method: "members.list" }],
    [{ method: "members.list", params: [] }],
    [{ method: "members.list", params: {}, extra: 1 }],
    [{ method: "invites.create", params: { pad: "x".repeat(5000) } }],
    [{ method: "members.list", params: {} }, "extra"],
  ],
  [CHANNELS.remotePeer]: [
    [],
    [{ op: "open" }],
    [{ op: "open", peer: "xyz" }],
    [{ op: "send", session: 1, channel: "link", data: "AA==" }],
    [{ op: "poll", session: 0 }],
    [{ op: "close", session: 1, extra: 1 }],
    [{ op: "close", session: 1 }, "extra"],
  ],
  [CHANNELS.scOpen]: [[1]],
  [CHANNELS.scClose]: [["x"]],
  [CHANNELS.scReq]: [
    [],
    [null],
    ["frame"],
    [{ id: 1, method: "get" }],
    [{ id: 0, method: "get", params: {} }],
    [{ id: 1.5, method: "get", params: {} }],
    [{ id: "1", method: "get", params: {} }],
    [{ id: 1, method: "", params: {} }],
    [{ id: 1, method: "m".repeat(65), params: {} }],
    [{ id: 1, method: "get", params: {}, conn: 3 }],
    [{ id: 1, method: "get", params: {} }, "extra"],
  ],
  [CHANNELS.scCancel]: [[], ["1"], [0], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1], [1, 2]],
  [CHANNELS.windowAlwaysOnTop]: [[], ["true"], [1], [null], [true, false]],
  [CHANNELS.windowIsAlwaysOnTop]: [[true]],
  [CHANNELS.windowFocus]: [[1]],
  [CHANNELS.windowTitleBar]: [[], ["red"], ["#fff"], ["#12345g"], [0x123456], ["#123456", "x"]],
  [CHANNELS.openExternal]: [
    [],
    [42],
    ["file:///C:/Windows"],
    ["javascript:alert(1)"],
    ["ms-settings:"],
    ["https://user:pw@example.com/"],
    ["https://example.com/" + "a".repeat(8 * 1024)],
    ["https://example.com/", "extra"],
  ],
  [CHANNELS.saveFile]: [
    [],
    [null],
    [{ suggestedName: "a.md", bytes: new Uint8Array(1) }],
    [{ suggestedName: "a.md", bytes: new Uint8Array(1), kind: "exe" }],
    [{ suggestedName: "../a.md", bytes: new Uint8Array(1), kind: "md" }],
    [{ suggestedName: "C:\\a.md", bytes: new Uint8Array(1), kind: "md" }],
    [{ suggestedName: "a\u0000.md", bytes: new Uint8Array(1), kind: "md" }],
    [{ suggestedName: "a".repeat(201), bytes: new Uint8Array(1), kind: "md" }],
    [{ suggestedName: "a.md", bytes: "text", kind: "md" }],
    [{ suggestedName: "a.md", bytes: new Uint8Array(1), kind: "md", path: "C:\\" }],
    [{ suggestedName: "a.md", bytes: new Uint8Array(1), kind: "md" }, "extra"],
  ],
  [CHANNELS.filesReady]: [[1]],
  [CHANNELS.updateCheck]: [[1]],
  [CHANNELS.updateDownload]: [["https://example.com/"]],
  [CHANNELS.updateInstall]: [[1]],
  [CHANNELS.aiKeysHas]: [[], [1], ["Bad Id"], ["a", "b"]],
  [CHANNELS.aiKeysSet]: [[], ["a"], ["a", ""], ["a", "has space"], [1, "k"], ["a", "k", "x"]],
  [CHANNELS.aiKeysRemove]: [[], ["../x"], ["a", "b"]],
  [CHANNELS.aiDeclare]: [
    [],
    ["https://api.example.com"],
    [[1]],
    [["https://api.example.com/v1"]],
    [["http://example.com"]],
    [["https://api.example.com"], "extra"],
  ],
  [CHANNELS.aiConfigure]: [
    [],
    ["a"],
    ["a", "ftp://x"],
    ["a", "http://example.com"],
    ["a", "https://u:p@x.com"],
  ],
  [CHANNELS.aiRequest]: [
    [],
    [null],
    [{ id: 1 }],
    [{ ...AI_REQ, method: "PUT" }],
    [{ ...AI_REQ, id: 0 }],
    [AI_REQ, "extra"],
  ],
  [CHANNELS.aiAbort]: [[], ["1"], [0], [1.5], [1, 2]],
  [CHANNELS.aiAgyStatus]: [[1]],
  [CHANNELS.aiAgyChoose]: [["C:/agy.exe"]],
  [CHANNELS.aiAgyCheck]: [["C:/agy.exe"]],
  [CHANNELS.aiAgyConfirm]: [["1.6.0"]],
  [CHANNELS.aiAgyRun]: [
    [],
    [null],
    [{ id: 1 }],
    [{ id: 0, prompt: "x" }],
    [{ id: 1, prompt: "" }],
    [{ id: 1, prompt: 5 }],
    [{ id: 1, prompt: "x", path: "C:/evil.exe" }],
    [{ id: 1, prompt: "x", args: ["--x"] }],
    [{ id: 1, prompt: "x" }, "extra"],
  ],
  [CHANNELS.aiAgyAbort]: [[], ["1"], [0], [1, 2]],
  [CHANNELS.githubStatus]: [[1]],
  [CHANNELS.githubDisconnect]: [["vault"]],
  [CHANNELS.githubConnect]: [
    [],
    [null],
    [{ ...CONNECT, extra: 1 }],
    [{ ...CONNECT, owner: "a/b" }],
    [{ ...CONNECT, owner: "-bad" }],
    [{ ...CONNECT, name: ".." }],
    [{ ...CONNECT, name: "a/b" }],
    [{ ...CONNECT, branch: "../main" }],
    [{ ...CONNECT, branch: "a..b" }],
    [{ ...CONNECT, token: "" }],
    [{ ...CONNECT, token: 42 }],
    [{ ...CONNECT, token: "x".repeat(513) }],
    [{ ...CONNECT, remember: "yes" }],
    [CONNECT, "extra"],
  ],
  [CHANNELS.githubRequest]: [
    [],
    [null],
    ["getRepo"],
    [{ op: "fetch", args: [] }],
    [{ op: "getRepo", args: [], url: "https://api.github.com/user" }],
    [{ op: "getRepo", args: [], headers: { Authorization: "x" } }],
    [{ op: "constructor", args: [] }],
    [{ op: "toString", args: [] }],
    [{ op: "getRepo", args: {} }],
    [{ op: "getRepo" }],
    [{ op: "getRepo", args: [] }, "extra"],
  ],
  [CHANNELS.githubSyncState]: [
    [],
    [null],
    ["load"],
    [{ op: "load", arg: 1 }],
    [{ op: "nope" }],
    [{ op: "constructor" }],
    [{ op: "save", arg: { v: 2 } }],
    [{ op: "save", arg: "x" }],
    [{ op: "loadBaseIndex", arg: "../../x" }],
    [{ op: "saveBaseIndex", arg: { commit: "abc", entries: [] } }],
    [{ op: "saveBaseIndex", arg: { commit: "a".repeat(40), entries: ["x"] } }],
    [{ op: "getBlobIds", arg: "k" }],
    [{ op: "putBlobIds", arg: [{ key: "k", sha: "zz" }] }],
    [{ op: "load", path: "x" }],
    [{ op: "load" }, "extra"],
  ],
  [CHANNELS.webState]: [[1]],
  [CHANNELS.webDownload]: [["https://example.com/"]],
  [CHANNELS.webCancel]: [[1]],
  [CHANNELS.webApply]: [["x"]],
  [CHANNELS.webApplyAnyway]: [[true]],
  [CHANNELS.webPrepared]: [[], [1], ["0123456789ABCDEF"], ["0123456789abcdef", "x"]],
  [CHANNELS.webBooted]: [[], [1], ["../x"], [null, "x"]],
  [CHANNELS.webBootFailed]: [[], [1], ["../x"], [null, "x"]],
  [CHANNELS.dialogReady]: [[1]],
  [CHANNELS.dialogAnswer]: [[], [1], [1, "0"], ["1", 0], [1, 0.5], [1, 0, 2], [{ id: 1 }, 0]],
  [CHANNELS.pluginsDeclareNet]: [
    [],
    ["https://a.example"],
    [[1]],
    [["https://a.example/path"]],
    [["http://example.com"]],
    [["https://*.example.com"]],
    [["https://user@a.example"]],
    [Array.from({ length: 101 }, (_, i) => `https://a${String(i)}.example`)],
    [["https://a.example"], "extra"],
  ],
  [CHANNELS.pluginsRequestNet]: [
    [],
    ["https://a.example"],
    [{ ...NET_REQ, origin: "http://a.example" }],
    [{ ...NET_REQ, kind: "x" }],
    [{ ...NET_REQ, extra: 1 }],
    [{ ...NET_REQ, plugin: "" }],
    [NET_REQ, "extra"],
  ],
  [CHANNELS.pluginsNarrowNet]: [
    [],
    ["https://a.example"],
    [["http://example.com"]],
    [["https://a.example/path"]],
    [["https://a.example"], "extra"],
  ],
  [CHANNELS.pluginsDownload]: [
    [],
    [1],
    [null],
    [{ url: "https://a.example/p" }],
    ["https://a.example/p", "x"],
  ],
};

/** One well-formed call per channel, to show the refusals above are about the arguments. */
const VALID: Record<string, unknown[]> = {
  [CHANNELS.boot]: [],
  [CHANNELS.info]: [],
  [CHANNELS.vaultCurrent]: [],
  [CHANNELS.vaultRecent]: [],
  [CHANNELS.vaultChoose]: [],
  [CHANNELS.vaultDefault]: [],
  [CHANNELS.vaultOpen]: ["v1"],
  [CHANNELS.vaultForget]: ["v1"],
  [CHANNELS.vaultReveal]: [NOTE_ID],
  [CHANNELS.scOpen]: [],
  [CHANNELS.scClose]: [],
  [CHANNELS.scReq]: [{ id: 1, method: "get", params: { id: NOTE_ID } }],
  [CHANNELS.scCancel]: [1],
  [CHANNELS.windowAlwaysOnTop]: [true],
  [CHANNELS.windowIsAlwaysOnTop]: [],
  [CHANNELS.windowFocus]: [],
  [CHANNELS.windowTitleBar]: ["#1b1d21"],
  [CHANNELS.openExternal]: ["https://example.com/"],
  [CHANNELS.saveFile]: [{ suggestedName: "a.md", bytes: new Uint8Array(1), kind: "md" }],
  [CHANNELS.filesReady]: [],
  [CHANNELS.updateCheck]: [],
  [CHANNELS.updateDownload]: [],
  [CHANNELS.aiKeysHas]: ["p"],
  [CHANNELS.aiKeysSet]: ["p", "sk-test-1234567890"],
  [CHANNELS.aiKeysRemove]: ["p"],
  [CHANNELS.aiDeclare]: [["https://api.example.com"]],
  [CHANNELS.aiConfigure]: ["p", "https://api.example.com"],
  [CHANNELS.aiRequest]: [AI_REQ],
  [CHANNELS.aiAbort]: [1],
  [CHANNELS.aiAgyStatus]: [],
  [CHANNELS.aiAgyChoose]: [],
  [CHANNELS.aiAgyCheck]: [],
  [CHANNELS.aiAgyConfirm]: [],
  [CHANNELS.aiAgyRun]: [{ id: 1, prompt: "hello" }],
  [CHANNELS.aiAgyAbort]: [1],
  [CHANNELS.githubStatus]: [],
  [CHANNELS.githubDisconnect]: [],
  [CHANNELS.githubConnect]: [CONNECT],
  [CHANNELS.githubRequest]: [{ op: "getHead", args: ["main"] }],
  [CHANNELS.githubSyncState]: [{ op: "load" }],
  [CHANNELS.webState]: [],
  [CHANNELS.webDownload]: [],
  [CHANNELS.webCancel]: [],
  [CHANNELS.webApply]: [],
  [CHANNELS.webApplyAnyway]: [],
  [CHANNELS.webPrepared]: ["0123456789abcdef"],
  [CHANNELS.webBooted]: [null],
  [CHANNELS.webBootFailed]: ["1.2.3+0123456789ab"],
  [CHANNELS.dialogReady]: [],
  [CHANNELS.dialogAnswer]: [1, 0],
  [CHANNELS.pluginsDeclareNet]: [["https://a.example", "http://127.0.0.1:8080"]],
  [CHANNELS.pluginsRequestNet]: [NET_REQ],
  [CHANNELS.pluginsNarrowNet]: [["https://a.example"]],
  [CHANNELS.pluginsDownload]: ["https://a.example/p-1.0.0.postapad-plugin"],
  [CHANNELS.remoteState]: [],
  [CHANNELS.remoteStart]: [{ bind: "loopback", port: 8787 }],
  [CHANNELS.remoteStop]: [],
  [CHANNELS.remoteAdmin]: [
    { method: "invites.create", params: { role: "editor", ttlMinutes: 10 } },
  ],
  [CHANNELS.remotePeer]: [{ op: "poll", session: 1, waitMs: 500 }],
};

/** Channels that are refused as `unsupported` whatever the arguments (no valid call exists yet). */
const UNSUPPORTED = [CHANNELS.updateInstall] as string[];

let r: ReturnType<typeof rig>;
beforeEach(() => {
  h.invoke.clear();
  h.on.clear();
  vi.clearAllMocks();
  r = rig();
});

const registered = (): string[] => [...h.invoke.keys(), ...h.on.keys()].sort();

/** True when the call had an effect beyond logging (a dependency, a native call or a reply). */
function hadEffect(e: FakeEvent): boolean {
  return (
    r.calls.length > 0 ||
    h.openExternal.mock.calls.length > 0 ||
    h.showSaveDialog.mock.calls.length > 0 ||
    h.win.setAlwaysOnTop.mock.calls.length > 0 ||
    h.win.focus.mock.calls.length > 0 ||
    h.win.setTitleBarOverlay.mock.calls.length > 0 ||
    (e.returnValue !== undefined && e.returnValue !== null)
  );
}

describe("IPC table in docs/DESKTOP.md", () => {
  it("documents exactly the channels main registers, with their kind", () => {
    const doc = documented("ipc-requests");
    expect([...doc.keys()].sort()).toEqual(registered());
    for (const [channel, kind] of doc) {
      expect(kindOf.get(channel), channel).toBe(kind);
      expect(h.invoke.has(channel), channel).toBe(kind === "invoke");
    }
  });

  it("documents exactly the push channels, and main registers none of them", () => {
    const doc = documented("ipc-push");
    const push = [...kindOf].filter(([, k]) => k === "push").map(([c]) => c);
    expect([...doc.keys()].sort()).toEqual(push.sort());
    for (const c of push) expect(registered()).not.toContain(c);
  });

  it("registers every non-push channel of the shared table", () => {
    const expected = [...kindOf].filter(([, k]) => k !== "push").map(([c]) => c);
    expect(registered()).toEqual(expected.sort());
  });
});

describe("IPC sender check", () => {
  const strangers: [string, Parameters<typeof event>[0]][] = [
    ["another origin", { url: "https://example.com/" }],
    ["another app host", { url: "app://evil/" }],
    ["a data: page", { url: "data:text/html,x" }],
    ["a subframe", { subframe: true }],
    ["an unknown window", { windowId: 99 }],
    ["no frame", { noFrame: true }],
  ];

  it.each(strangers)("every channel refuses %s, even with valid arguments", async (_name, opts) => {
    for (const channel of registered()) {
      const e = event(opts);
      const res = await call(channel, e, VALID[channel] ?? []);
      if (h.invoke.has(channel)) expect(res, channel).toEqual({ ok: false, error: "rejected" });
      expect(hadEffect(e), channel).toBe(false);
      expect(e.sent, channel).toEqual([]);
    }
    expect(r.errors.length).toBe(registered().length);
    expect(r.errors.every((x) => x.event === "ipc-rejected")).toBe(true);
  });

  it("boot starts a new AI declaration for its top frame only; a refused boot leaves nothing to declare", async () => {
    const declare = () => call(CHANNELS.aiDeclare, event(), [["https://api.example.com"]]);
    expect(await declare()).toEqual({ ok: false, error: "invalid-argument:not-started" });
    await call(CHANNELS.boot, event({ subframe: true }), []);
    expect(await declare()).toEqual({ ok: false, error: "invalid-argument:not-started" });
    await call(CHANNELS.boot, event(), []);
    expect(await declare()).toEqual({ ok: true, value: undefined });
    await call(CHANNELS.boot, event({ url: "https://evil.example.net/" }), []);
    expect(await declare()).toEqual({ ok: false, error: "invalid-argument:not-started" });
  });

  it("boot accepts the empty URL of a frame that has not committed yet, and only boot does", async () => {
    const e = event({ url: "" });
    await call(CHANNELS.boot, e, []);
    expect(e.returnValue).toMatchObject({ shellApi: expect.any(Number) as number });
    const res = await call(CHANNELS.info, event({ url: "" }), []);
    expect(res).toEqual({ ok: false, error: "rejected" });
  });
});

describe("IPC argument validation", () => {
  it("has malformed and valid cases for every registered channel", () => {
    expect(Object.keys(MALFORMED).sort()).toEqual(registered());
    const withValid = registered().filter((c) => !UNSUPPORTED.includes(c));
    expect(Object.keys(VALID).sort()).toEqual(withValid);
  });

  it.each(Object.entries(MALFORMED))("%s refuses malformed arguments", async (channel, cases) => {
    for (const args of cases) {
      vi.clearAllMocks();
      r.calls.length = 0;
      const e = event();
      const res = await call(channel, e, args);
      const label = `${channel} ${JSON.stringify(args)}`;
      expect(hadEffect(e), label).toBe(false);
      if (channel === CHANNELS.openExternal) {
        // Refusals resolve `false` (the page shows "could not open"), never reach the OS.
        expect(res.ok ? res.value : res.error, label).toSatisfy(
          (v: unknown) =>
            v === false || (typeof v === "string" && v.startsWith("invalid-argument")),
        );
      } else if (h.invoke.has(channel)) {
        expect(res.ok, label).toBe(false);
        if (!res.ok) expect(res.error, label).toMatch(/^invalid-argument:/);
      } else if (channel === CHANNELS.aiRequest || channel === CHANNELS.aiAgyRun) {
        // A bad envelope is dropped, or answered with an error event for its id; never forwarded.
        for (const m of e.sent) expect(m.payload, label).toMatchObject({ t: "error" });
      } else if (channel === CHANNELS.scReq) {
        // A bad envelope is answered on the frame channel with a bad-request error, never forwarded.
        expect(e.sent, label).toHaveLength(1);
        expect(e.sent[0]?.payload, label).toMatchObject({
          ok: false,
          error: { code: "bad-request" },
        });
      } else {
        expect(e.sent, label).toEqual([]);
      }
    }
  });

  it.each(Object.entries(VALID))("%s accepts well-formed arguments", async (channel, args) => {
    // The page declares its origins at startup (after its preload's boot message); a key is bound to the base origin
    // known when it is set.
    if (
      [
        CHANNELS.aiDeclare,
        CHANNELS.aiConfigure,
        CHANNELS.aiKeysSet,
        CHANNELS.aiKeysRemove,
        CHANNELS.aiAgyRun,
        CHANNELS.pluginsDeclareNet,
        CHANNELS.pluginsRequestNet,
        CHANNELS.pluginsNarrowNet,
      ].some((c) => c === channel)
    )
      await call(CHANNELS.boot, event(), []);
    if (channel === CHANNELS.pluginsRequestNet || channel === CHANNELS.pluginsNarrowNet)
      await call(CHANNELS.pluginsDeclareNet, event(), [["https://z.example"]]);
    if (channel === CHANNELS.aiConfigure || channel === CHANNELS.aiKeysSet)
      await call(CHANNELS.aiDeclare, event(), [["https://api.example.com"]]);
    if (channel === CHANNELS.aiKeysSet)
      await call(CHANNELS.aiConfigure, event(), ["p", "https://api.example.com/v1"]);
    const e = event();
    const res = await call(channel, e, args);
    expect(res.ok, channel).toBe(true);
    if (channel === CHANNELS.boot) expect(e.returnValue).not.toBeNull();
  });

  it("passes the sender window and the checked value of the web-layer sends", async () => {
    await call(CHANNELS.webPrepared, event(), ["0123456789abcdef"]);
    await call(CHANNELS.webBooted, event(), ["1.2.3+0123456789ab"]);
    await call(CHANNELS.webBootFailed, event(), [null]);
    expect(r.calls).toEqual([
      `web.prepared ${KNOWN_WINDOW} 0123456789abcdef`,
      `web.booted ${KNOWN_WINDOW} 1.2.3+0123456789ab`,
      `web.bootFailed ${KNOWN_WINDOW} null`,
    ]);
  });

  it.each(UNSUPPORTED)("%s is refused as unsupported", async (channel) => {
    const e = event();
    expect(await call(channel, e, [])).toEqual({ ok: false, error: "unsupported" });
    expect(hadEffect(e)).toBe(false);
  });
});

describe("plugin channels", () => {
  const ORIGINS = ["https://a.example"];
  const declare = (opts: Parameters<typeof event>[0] = {}) =>
    call(CHANNELS.pluginsDeclareNet, event(opts), [ORIGINS]);

  it("accepts one declaration per page load, from the frame that booted", async () => {
    expect(await declare()).toEqual({ ok: false, error: "not-started" });
    await call(CHANNELS.boot, event({ subframe: true }), []);
    expect(await declare()).toEqual({ ok: false, error: "not-started" });
    await call(CHANNELS.boot, event(), []);
    expect(await declare()).toEqual({ ok: true, value: undefined });
    expect(await declare()).toEqual({ ok: false, error: "already-declared" });
    // The next page starts with nothing declared.
    await call(CHANNELS.boot, event(), []);
    expect(await declare()).toEqual({ ok: true, value: undefined });
    // A refused boot leaves nothing to declare into.
    await call(CHANNELS.boot, event({ url: "https://evil.example.net/" }), []);
    expect(await declare()).toEqual({ ok: false, error: "not-started" });
    expect(r.calls.filter((c) => c.startsWith("plugins.declare"))).toHaveLength(2);
  });

  it("admits exactly the declared origins, for the net frame under the booted frame only", async () => {
    await call(CHANNELS.boot, event(), []);
    await declare();
    const NETF = "app://postapad/plugin-net.html";
    const req = (
      url: string,
      o: { parent?: string; resourceType?: string; wc?: number; frameUrl?: string } = {},
    ) =>
      r.net.admits({
        url,
        resourceType: o.resourceType ?? "xhr",
        webContentsId: o.wc ?? KNOWN_WINDOW,
        frame: "1:5",
        parent: o.parent ?? "1:1",
        frameUrl: o.frameUrl ?? NETF,
      });
    expect(req("https://a.example/v1/x?q=1")).toBe(true);
    expect(req("https://b.example/")).toBe(false);
    expect(req("https://a.example/", { parent: "1:2" })).toBe(false);
    expect(req("https://a.example/", { frameUrl: "about:srcdoc" })).toBe(false); // a plugin frame
    expect(req("https://a.example/", { resourceType: "subFrame" })).toBe(false);
    expect(req("https://a.example/", { resourceType: "script" })).toBe(false);
    expect(req("https://a.example/", { wc: 99 })).toBe(false);
  });

  it("asks the user first, grants only on yes, and only for the page that asked", async () => {
    const ask = () => call(CHANNELS.pluginsRequestNet, event(), [NET_REQ]);
    const admits = () =>
      r.net.admits({
        url: "https://b.example/",
        resourceType: "xhr",
        webContentsId: KNOWN_WINDOW,
        frame: "1:5",
        parent: "1:1",
        frameUrl: "app://postapad/plugin-net.html",
      });
    await call(CHANNELS.boot, event(), []);
    expect(await ask()).toEqual({ ok: false, error: "not-started" }); // not declared yet
    expect(r.calls.some((c) => c.startsWith("plugins.askNet"))).toBe(false); // and no dialog was shown
    await declare();
    expect(admits()).toBe(false);
    expect(await ask()).toEqual({ ok: true, value: "granted" });
    expect(admits()).toBe(true);
    expect(r.calls.some((c) => c.startsWith("plugins.askNet"))).toBe(true);
    // The dialog's no grants nothing.
    r = rig({ askNet: () => Promise.resolve(false) });
    await call(CHANNELS.boot, event(), []);
    await declare();
    expect(await ask()).toEqual({ ok: true, value: "denied" });
    expect(admits()).toBe(false);
  });

  it("refuses a grant whose page reloaded while the dialog was open", async () => {
    let answer: (v: boolean) => void = () => undefined;
    r = rig({
      askNet: () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    });
    await call(CHANNELS.boot, event(), []);
    await declare();
    const pending = call(CHANNELS.pluginsRequestNet, event(), [NET_REQ]);
    // A second question of the window while one is open.
    expect(await call(CHANNELS.pluginsRequestNet, event(), [NET_REQ])).toEqual({
      ok: true,
      value: "busy",
    });
    await call(CHANNELS.boot, event({ frameId: 2 }), []); // the page loaded again
    answer(true);
    expect(await pending).toEqual({ ok: false, error: "not-started" });
  });

  it("refuses a grant for a page that started again with the same frame keys", async () => {
    let answer: (v: boolean) => void = () => undefined;
    r = rig({
      askNet: () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    });
    await call(CHANNELS.boot, event(), []);
    await declare();
    const pending = call(CHANNELS.pluginsRequestNet, event(), [NET_REQ]);
    await call(CHANNELS.boot, event(), []); // a reload that keeps the frame's keys, and declares again
    await declare();
    answer(true);
    expect(await pending).toEqual({ ok: false, error: "not-started" });
  });

  it("narrows the declaration and refuses other windows for both calls", async () => {
    await call(CHANNELS.boot, event(), []);
    await declare();
    expect(await call(CHANNELS.pluginsNarrowNet, event(), [[]])).toEqual({
      ok: true,
      value: undefined,
    });
    expect(
      r.net.admits({
        url: "https://a.example/",
        resourceType: "xhr",
        webContentsId: KNOWN_WINDOW,
        frame: "1:5",
        parent: "1:1",
        frameUrl: "app://postapad/plugin-net.html",
      }),
    ).toBe(false);
    r = rig({ openerOf: () => 1 });
    await call(CHANNELS.boot, event(), []);
    expect(await call(CHANNELS.pluginsRequestNet, event(), [NET_REQ])).toEqual({
      ok: false,
      error: "not-main-window",
    });
    expect(await call(CHANNELS.pluginsNarrowNet, event(), [[]])).toEqual({
      ok: false,
      error: "not-started",
    });
    expect(r.calls).toEqual([]);
  });

  it("refuses a declaration or a download from a window other than the main window", async () => {
    r = rig({ openerOf: () => 1 });
    await call(CHANNELS.boot, event(), []);
    expect(await declare()).toEqual({ ok: false, error: "not-main-window" });
    const res = await call(CHANNELS.pluginsDownload, event(), ["https://a.example/p"]);
    expect(res).toEqual({ ok: false, error: "not-main-window" });
    expect(r.calls).toEqual([]);
  });

  it("runs one download per window at a time", async () => {
    let finish: (v: unknown) => void = () => undefined;
    r = rig({
      download: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const first = call(CHANNELS.pluginsDownload, event(), ["https://a.example/p"]);
    expect(await call(CHANNELS.pluginsDownload, event(), ["https://a.example/q"])).toEqual({
      ok: true,
      value: { ok: false, error: "busy" },
    });
    finish({ ok: true, bytes: new Uint8Array([1, 2]), name: "p" });
    expect(await first).toEqual({
      ok: true,
      value: { ok: true, bytes: new Uint8Array([1, 2]), name: "p" },
    });
    expect(r.calls).toEqual([`plugins.download ${KNOWN_WINDOW} https://a.example/p`]);
  });
});

describe("remote access channels", () => {
  it("passes a bind choice and a port, never an address, and plain admin params", async () => {
    await call(CHANNELS.remoteStart, event(), [{ bind: "lan", port: 9000 }]);
    await call(CHANNELS.remoteAdmin, event(), [
      { method: "members.setRole", params: { deviceId: "d1", role: "viewer" } },
    ]);
    expect(r.calls).toEqual([
      `remote.start {"bind":"lan","port":9000}`,
      `remote.admin members.setRole {"deviceId":"d1","role":"viewer"}`,
    ]);
  });

  it("refuses every remote access call from a window other than the main window", async () => {
    r = rig({ openerOf: () => 1 });
    for (const [channel, args] of [
      [CHANNELS.remoteState, []],
      [CHANNELS.remoteStart, [{ bind: "loopback", port: 8787 }]],
      [CHANNELS.remoteStop, []],
      [CHANNELS.remoteAdmin, [{ method: "members.list", params: {} }]],
    ] as const) {
      expect(await call(channel, event(), [...args])).toEqual({
        ok: false,
        error: "not-main-window",
      });
    }
    expect(r.calls).toEqual([]);
  });
});
