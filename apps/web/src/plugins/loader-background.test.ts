// The hidden background frame of a plugin that asks for one: it runs while the plugin is active and may reach a
// network origin, and goes away when the plugin is turned off.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginLoader, type LoaderDeps } from "./loader";
import type { Broker } from "./broker";
import type { PluginRegistry } from "./registry";
import type { PluginFrame } from "./sandbox/frame";
import type { UserOriginChange } from "./user-origins";

interface Over {
  background?: boolean;
  net?: string[];
  /** A slot for a user-chosen origin instead of a fixed one. */
  slot?: boolean;
  /** The frame never says hello. */
  silent?: boolean;
}

function manifestOf(over: Over = {}) {
  return {
    manifestVersion: 1,
    id: "bg-plugin",
    name: { en: "Background" },
    description: { en: "x" },
    version: "1.0.0",
    api: "1.2",
    publisher: "tests",
    license: "MIT",
    main: "main.js",
    permissions: ["net"],
    net: over.slot ? [] : (over.net ?? ["https://api.example.com"]),
    netUser: over.slot ? [{ id: "host", label: { en: "Host" } }] : [],
    contributes: {
      commands: [],
      views: [],
      importers: [],
      exporters: [],
      slots: [],
      skills: [],
      ...(over.background === false ? {} : { background: true }),
    },
    files: {},
  };
}

function setup(over: Over = {}) {
  const manifest = manifestOf(over);
  let enabled = true;
  let subscriber: () => void = () => undefined;
  const surfaces: string[] = [];
  const closed: string[] = [];
  const stops: ((reason: "failed" | "closed") => void)[] = [];
  const listeners = new Set<(c: UserOriginChange) => void>();
  const stored: Record<string, string> = {};
  let live = 0;
  const plugin = () => ({ id: manifest.id, version: manifest.version, enabled, manifest });
  const registry = {
    subscribe: (fn: () => void) => {
      subscriber = fn;
      return () => undefined;
    },
    list: () => Promise.resolve([plugin()]),
    grants: {
      get: () =>
        Promise.resolve({
          pluginId: manifest.id,
          version: manifest.version,
          permissions: ["net"],
          net: manifest.net,
        }),
    },
    userOrigins: {
      subscribe: (fn: (c: UserOriginChange) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      get: () => Promise.resolve(null),
      list: () => Promise.resolve({ ...stored }),
    },
    readBundle: () =>
      Promise.resolve({ ok: true, plugin: plugin(), main: new Uint8Array(), files: new Map() }),
  } as unknown as PluginRegistry;
  const broker = {
    forgetDeclined: () => undefined,
    revokeOrigin: () => undefined,
    session: () => ({
      handle: () => Promise.resolve({}),
      attach: () => undefined,
      dispose: () => undefined,
    }),
  } as unknown as Broker;
  const deps: LoaderDeps = {
    registry,
    broker,
    createNotes: () => Promise.resolve({ group: "g", ids: [] }),
    desktop: true,
    createFrame: (o) => {
      surfaces.push(o.surface.kind);
      live++;
      let ended = false;
      const stop = (reason: "failed" | "closed") => {
        if (ended) return;
        ended = true;
        live--;
        o.onStop?.(reason);
      };
      stops.push(stop);
      const frame = {
        element: {},
        connection: { emit: () => true, request: () => Promise.resolve({}) },
        close: () => {
          closed.push(o.surface.kind);
          stop("closed");
        },
      } as unknown as PluginFrame;
      if (!over.silent) queueMicrotask(() => o.onReady?.({} as never));
      return frame;
    },
  };
  const loader = new PluginLoader(deps);
  return {
    loader,
    surfaces,
    closed,
    live: () => live,
    /** The plugin's newest frame ends by itself (a crash). */
    crash: () => stops.at(-1)!("failed"),
    /** An older frame reports its end late. */
    stopFrame: (n: number) => stops[n]!("closed"),
    /** The user sets (or, with null, removes) the origin of the `host` slot, as the settings page does. */
    grant: async (origin: string | null) => {
      const previous = stored.host ?? null;
      if (origin === null) delete stored.host;
      else stored.host = origin;
      for (const fn of listeners)
        fn({ pluginId: "bg-plugin", slot: "host", previous, current: origin });
      await loader.idle();
      await new Promise((r) => setTimeout(r, 0));
    },
    disable: async () => {
      enabled = false;
      subscriber();
      await loader.idle();
    },
  };
}

beforeEach(() => {
  // The loader only needs a holder element for the hidden frame.
  vi.stubGlobal("document", {
    createElement: () => ({ hidden: false, dataset: {}, remove: () => undefined }),
    body: { append: () => undefined },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("background frame", () => {
  it("starts when the plugin is active and has a network origin, and closes when it is turned off", async () => {
    const s = setup();
    await s.loader.start();
    await s.loader.idle();
    expect(s.loader.statusOf("bg-plugin")).toEqual({ state: "active" });
    await vi.waitFor(() => expect(s.surfaces).toEqual(["background"]));
    expect(s.loader.statusOf("bg-plugin")).toEqual({ state: "active" });
    await s.disable();
    expect(s.closed).toEqual(["background"]);
    expect(s.loader.statusOf("bg-plugin")).toEqual({ state: "off" });
  });

  it("stays off for a plugin that did not ask for it", async () => {
    const s = setup({ background: false });
    await s.loader.start();
    await Promise.resolve();
    expect(s.surfaces).toEqual([]);
  });

  it("stays off when the plugin has no network origin", async () => {
    const s = setup({ net: [] });
    await s.loader.start();
    await Promise.resolve();
    expect(s.surfaces).toEqual([]);
  });

  it("follows the network origin: closes when the last one is removed, starts again when one comes back", async () => {
    const s = setup({ slot: true });
    await s.loader.start();
    await s.loader.idle();
    expect(s.surfaces).toEqual([]); // no origin yet
    await s.grant("https://a.example.com");
    await vi.waitFor(() => expect(s.live()).toBe(1));
    await s.grant(null);
    await vi.waitFor(() => expect(s.live()).toBe(0));
    await s.grant("https://b.example.com");
    await vi.waitFor(() => expect(s.live()).toBe(1));
    expect(s.surfaces).toEqual(["background", "background"]);
  });

  it("does not start a plugin that stopped again by itself; restart starts one new frame", async () => {
    const s = setup();
    await s.loader.start();
    await vi.waitFor(() => expect(s.live()).toBe(1));
    s.crash();
    expect(s.loader.statusOf("bg-plugin")).toEqual({ state: "stopped", reason: "failed" });
    await new Promise((r) => setTimeout(r, 0));
    expect(s.surfaces).toHaveLength(1);
    s.loader.restart("bg-plugin");
    await vi.waitFor(() => expect(s.live()).toBe(1));
    expect(s.surfaces).toHaveLength(2);
    expect(s.loader.statusOf("bg-plugin")).toEqual({ state: "active" });
  });

  it("restart with a live frame closes it first, and the old frame's late stop does not touch the new one", async () => {
    const s = setup();
    await s.loader.start();
    await vi.waitFor(() => expect(s.live()).toBe(1));
    s.loader.restart("bg-plugin");
    await vi.waitFor(() => expect(s.surfaces).toHaveLength(2));
    expect(s.live()).toBe(1); // never two frames at once
    expect(s.closed).toEqual(["background"]);
    s.stopFrame(0); // already ended: nothing changes
    s.loader.restart("bg-plugin");
    await vi.waitFor(() => expect(s.surfaces).toHaveLength(3));
    expect(s.live()).toBe(1);
  });

  it("a frame that does not say hello in time counts as stopped, and restart offers a new try", async () => {
    vi.useFakeTimers();
    try {
      const s = setup({ silent: true });
      await s.loader.start();
      await vi.advanceTimersByTimeAsync(10_001);
      expect(s.live()).toBe(0);
      expect(s.loader.statusOf("bg-plugin")).toEqual({ state: "stopped", reason: "failed" });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(s.surfaces).toHaveLength(1); // not started again on its own
      s.loader.restart("bg-plugin");
      expect(s.surfaces).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
