// The hidden background frame of a plugin that asks for one: it runs while the plugin is active and may reach a
// network origin, and goes away when the plugin is turned off.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginLoader, type LoaderDeps } from "./loader";
import type { Broker } from "./broker";
import type { PluginRegistry } from "./registry";
import type { PluginFrame } from "./sandbox/frame";

function manifestOf(over: { background?: boolean; net?: string[] } = {}) {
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
    net: over.net ?? ["https://api.example.com"],
    netUser: [],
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

function setup(over: { background?: boolean; net?: string[] } = {}) {
  const manifest = manifestOf(over);
  let enabled = true;
  let subscriber: () => void = () => undefined;
  const surfaces: string[] = [];
  const closed: string[] = [];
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
      subscribe: () => () => undefined,
      get: () => Promise.resolve(null),
      list: () => Promise.resolve({}),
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
      const frame = {
        element: {},
        connection: { emit: () => true, request: () => Promise.resolve({}) },
        close: () => {
          closed.push(o.surface.kind);
          o.onStop?.("closed");
        },
      } as unknown as PluginFrame;
      queueMicrotask(() => o.onReady?.({} as never));
      return frame;
    },
  };
  const loader = new PluginLoader(deps);
  return {
    loader,
    surfaces,
    closed,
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
});
