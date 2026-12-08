import { describe, expect, it, vi } from "vitest";
import {
  createPortPair,
  MAX_MESSAGE_BYTES,
  PluginClient,
  RpcFailure,
  validateManifest,
  type Permission,
  type PluginManifest,
  type RpcPort,
} from "@postapad/plugin-api";
import {
  PluginConnection,
  type ConnectionOptions,
  type StopReason,
} from "../src/plugins/sandbox/transport";

const manifest = ((): PluginManifest => {
  const r = validateManifest({
    manifestVersion: 1,
    id: "probe-test",
    name: { en: "Probe" },
    description: { en: "Test" },
    version: "1.2.3",
    api: "1.0",
    publisher: "Example",
    license: "MIT",
    main: "main.js",
    permissions: ["storage", "notes.read"],
    net: [],
    contributes: { views: [{ id: "v", title: { en: "V" }, placement: ["side"] }] },
    files: { "main.js": `sha256-${"A".repeat(43)}=` },
  });
  if (!r.ok) throw new Error("bad test manifest");
  return r.manifest;
})();

interface Harness {
  conn: PluginConnection;
  client: PluginClient;
  pluginPort: RpcPort;
  stops: StopReason[];
  tick: () => void;
}

function setup(
  over: Partial<ConnectionOptions> = {},
  granted: Permission[] = ["storage"],
): Harness {
  const [hostPort, pluginPort] = createPortPair();
  const stops: StopReason[] = [];
  let tickFn: () => void = () => undefined;
  const conn = new PluginConnection(hostPort, {
    manifest,
    permissions: new Set(granted),
    net: new Set(),
    surface: { kind: "view", id: "v", placement: "side" },
    locale: () => "ko",
    theme: () => ({ scheme: "dark", tokens: { "--bg": "#000" } }),
    every: (_ms, fn) => {
      tickFn = fn;
      return () => {
        tickFn = () => undefined;
      };
    },
    onStop: (r) => stops.push(r),
    ...over,
  });
  return {
    conn,
    client: new PluginClient(pluginPort),
    pluginPort,
    stops,
    tick: () => {
      tickFn();
    },
  };
}

const code = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => "ok",
    (e: unknown) => (e instanceof RpcFailure ? e.code : "?"),
  );

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("plugin connection: handshake and gate", () => {
  it("answers plugin.hello with the plugin's identity, permissions in force, surface, locale and theme", async () => {
    const onReady = vi.fn();
    const { client, conn } = setup({ onReady });
    const hello = await client.hello();
    expect(hello).toEqual({
      api: "1.0",
      pluginId: "probe-test",
      version: "1.2.3",
      locale: "ko",
      permissions: ["storage"],
      net: [],
      surface: { kind: "view", id: "v", placement: "side" },
      theme: { scheme: "dark", tokens: { "--bg": "#000" } },
    });
    expect(conn.ready).toEqual(hello);
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("refuses an incompatible plugin API version", async () => {
    const { client } = setup();
    expect(await code(client.hello("2.0"))).toBe("unsupported");
    expect(await code(client.hello("1.9"))).toBe("unsupported");
  });

  it("answers invalid to any request before the handshake", async () => {
    const { client } = setup();
    expect(await code(client.call("storage.get", { key: "a" }))).toBe("invalid");
  });

  it("checks in the spec's order: unknown method, permission, params", async () => {
    const handle = vi.fn(() => ({ value: null }));
    const { client } = setup({ handle });
    await client.hello();
    const raw = client as unknown as {
      call(m: string, p: unknown): Promise<unknown>;
    };
    expect(await code(raw.call("notes.teleport", {}))).toBe("unsupported");
    // notes.read is requested by the manifest but not granted
    expect(await code(raw.call("notes.snapshot", { limit: 0 }))).toBe("permission");
    expect(await code(raw.call("storage.get", {}))).toBe("invalid");
    expect(await code(raw.call("storage.get", { key: "a", extra: 1 }))).toBe("invalid");
    expect(handle).not.toHaveBeenCalled();
    expect(await code(raw.call("storage.get", { key: "a" }))).toBe("ok");
    expect(handle).toHaveBeenCalledWith("storage.get", { key: "a" });
  });

  it("answers unavailable when the runtime has no handler", async () => {
    const { client } = setup();
    await client.hello();
    expect(await code(client.call("storage.get", { key: "a" }))).toBe("unavailable");
  });

  it("passes RpcFailure codes of the runtime through", async () => {
    const { client } = setup({
      handle: () => {
        throw new RpcFailure("quota", "full");
      },
    });
    await client.hello();
    expect(await code(client.call("storage.set", { key: "a", value: 1 }))).toBe("quota");
  });

  it("rate-limits per method (plugin.hello: burst 2)", async () => {
    let t = 0;
    const { client } = setup({ now: () => t });
    expect(await code(client.hello())).toBe("ok");
    expect(await code(client.hello())).toBe("ok");
    expect(await code(client.hello())).toBe("rate-limited");
    t += 10_000; // refill 0.1 per second
    expect(await code(client.hello())).toBe("ok");
  });

  it("refuses an answer over the message cap with too-large", async () => {
    const { client } = setup({ handle: () => ({ value: "x".repeat(MAX_MESSAGE_BYTES) }) });
    await client.hello();
    expect(await code(client.call("storage.get", { key: "a" }))).toBe("too-large");
  });

  it("refuses an incoming message over the cap", async () => {
    const handle = vi.fn(() => ({}));
    const { client } = setup({ handle });
    await client.hello();
    const big = "y".repeat(MAX_MESSAGE_BYTES);
    expect(await code(client.call("storage.set", { key: "a", value: big }))).toBe("too-large");
    expect(handle).not.toHaveBeenCalled();
  });
});

describe("plugin connection: events", () => {
  it("passes forwarded shortcuts on, drops plain typing, bare modifiers and keys before the handshake", async () => {
    const onKey = vi.fn();
    const { client } = setup({ onKey });
    const k = { code: "KeyK", ctrlKey: true, altKey: false, shiftKey: false, metaKey: false };
    client.emit("keys.forward", { ...k, key: "k" });
    await flush();
    expect(onKey).not.toHaveBeenCalled();
    await client.hello();
    client.emit("keys.forward", { ...k, key: "Control", code: "ControlLeft" });
    client.emit("keys.forward", { ...k, key: "a", ctrlKey: false });
    client.emit("keys.forward", { ...k, key: "k" });
    await flush();
    expect(onKey.mock.calls.map((c) => (c[0] as { key: string }).key)).toEqual(["k"]);
  });

  it("stops a plugin that reports an error before its handshake (boot failure)", async () => {
    const onPluginError = vi.fn();
    const { client, stops } = setup({ onPluginError });
    client.emit("plugin.error", { message: "boot: SyntaxError" });
    await flush();
    expect(onPluginError).toHaveBeenCalledWith("boot: SyntaxError");
    expect(stops).toEqual(["failed"]);
  });

  it("stops a running plugin after too many errors", async () => {
    const { client, stops } = setup({ maxErrors: 3 });
    await client.hello();
    for (let i = 0; i < 3; i++) client.emit("plugin.error", { message: `e${i}` });
    await flush();
    expect(stops).toEqual(["errors"]);
  });

  it("sends host events only after the handshake and never over the cap", async () => {
    const { client, conn } = setup();
    const seen = vi.fn();
    client.on("visibility", seen);
    expect(conn.emit("visibility", { visible: true })).toBe(false);
    await client.hello();
    expect(conn.emit("visibility", { visible: false })).toBe(true);
    expect(
      conn.emit("theme", { scheme: "light", tokens: { "--x": "z".repeat(MAX_MESSAGE_BYTES) } }),
    ).toBe(false);
    await flush();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledWith({ visible: false });
  });
});

describe("plugin connection: host requests, watchdog and stop", () => {
  it("validates the plugin's result of a host request", async () => {
    const { client, conn } = setup();
    expect(await code(conn.request("command.run", { id: "x" }))).toBe("unavailable");
    await client.hello();
    client.handle("command.run", () => ({}));
    expect(await code(conn.request("command.run", { id: "x" }))).toBe("ok");
    client.handle("export.run", () => ({ files: [{ name: "../evil", bytes: new Uint8Array(1) }] }));
    expect(await code(conn.request("export.run", { exporterId: "e", notes: [] }))).toBe("invalid");
  });

  it("keeps a frame that answers pings and stops one that misses three in a row", async () => {
    const { client, tick, stops, conn } = setup({ watchdog: { intervalMs: 1, maxMissed: 3 } });
    await client.hello();
    for (let i = 0; i < 5; i++) {
      tick();
      await flush();
    }
    expect(stops).toEqual([]);
    client.close(); // the plugin stops answering
    tick(); // sends a ping that is never answered
    tick();
    tick();
    expect(stops).toEqual([]);
    tick();
    expect(stops).toEqual(["unresponsive"]);
    expect(conn.stopReason).toBe("unresponsive");
  });

  it("stop() fails pending requests with closed and reports once", async () => {
    const { client, conn, stops } = setup();
    await client.hello();
    client.handle("command.run", () => new Promise<Record<string, never>>(() => undefined));
    const pending = code(conn.request("command.run", { id: "x" }));
    conn.stop("navigated");
    conn.stop("closed");
    expect(await pending).toBe("closed");
    expect(stops).toEqual(["navigated"]);
    expect(await code(conn.request("ping", {}))).toBe("closed");
  });
});
