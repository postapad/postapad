// User origins and the loader: a grant that lands while a plugin loads, the origin set built before the plugin runs,
// live changes applied one after another, and uninstalling.
import { describe, expect, it, vi } from "vitest";
import { PluginLoader, type LoaderDeps } from "./loader";
import type { Broker } from "./broker";
import type { PluginRegistry } from "./registry";
import type { UserOriginChange } from "./user-origins";

const manifest = {
  manifestVersion: 1,
  id: "inbox-plugin",
  name: { en: "Inbox" },
  description: { en: "x" },
  version: "1.0.0",
  api: "1.1",
  publisher: "tests",
  license: "MIT",
  main: "main.js",
  permissions: ["net"],
  net: [],
  netUser: [{ id: "host", label: { en: "Host" } }],
  contributes: { commands: [], views: [], importers: [], exporters: [], slots: [], skills: [] },
  files: {},
};

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}
const deferred = (): Deferred => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

function setup(opts: { desktop?: boolean } = {}) {
  const listeners = new Set<(c: UserOriginChange) => void>();
  const stored: Record<string, string> = {};
  const bundleReads: Deferred[] = [];
  const listReads: Deferred[] = [];
  const bundleStarted: (() => void)[] = [];
  const listStarted: (() => void)[] = [];
  let holdLists = false;
  let running = 0;
  let maxRunning = 0;
  let subscriber: () => void = () => undefined;
  const enabled = true;
  const revoked: string[] = [];
  const forgotten: string[] = [];
  const uninstalled: string[] = [];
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
          net: [],
        }),
    },
    userOrigins: {
      subscribe: (fn: (c: UserOriginChange) => void) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
      get: () => Promise.resolve(null),
      // Reads what is stored when the read begins, then (when held) waits: a change may land in between.
      list: async () => {
        const seen = { ...stored };
        running++;
        maxRunning = Math.max(maxRunning, running);
        listStarted.shift()?.();
        if (holdLists) {
          const d = deferred();
          listReads.push(d);
          await d.promise;
        }
        running--;
        return seen;
      },
    },
    readBundle: async () => {
      bundleStarted.shift()?.();
      const d = deferred();
      bundleReads.push(d);
      await d.promise;
      return { ok: true, plugin: plugin(), main: new Uint8Array(), files: new Map() };
    },
    uninstall: (id: string) => {
      uninstalled.push(id);
      return Promise.resolve(true);
    },
  } as unknown as PluginRegistry;
  const broker = {
    forgetDeclined: (id: string) => forgotten.push(id),
    revokeOrigin: (_id: string, o: string) => revoked.push(o),
  } as unknown as Broker;
  const deps: LoaderDeps = {
    registry,
    broker,
    createNotes: () => Promise.resolve({ group: "g", ids: [] }),
    desktop: opts.desktop ?? true,
  };
  const loader = new PluginLoader(deps);
  const grant = (slot: string, origin: string | null) => {
    const previous = stored[slot] ?? null;
    if (origin === null) Reflect.deleteProperty(stored, slot);
    else stored[slot] = origin;
    for (const fn of listeners) fn({ pluginId: manifest.id, slot, previous, current: origin });
  };
  return {
    loader,
    deps,
    grant,
    revoked,
    forgotten,
    uninstalled,
    bundleReads,
    listReads,
    hold: () => (holdLists = true),
    release: () => (holdLists = false),
    resync: () => subscriber(),
    maxRunning: () => maxRunning,
    nextBundleRead: () => new Promise<void>((r) => bundleStarted.push(r)),
    nextListRead: () => new Promise<void>((r) => listStarted.push(r)),
  };
}

describe("origin grants while a plugin loads", () => {
  it("applies a grant that lands during the load", async () => {
    const s = setup();
    const started = s.nextBundleRead();
    const done = s.loader.start();
    await started;
    s.grant("host", "https://inbox.example.com");
    s.bundleReads[0]!.resolve();
    await done;
    expect(s.loader.statusOf("inbox-plugin")).toEqual({ state: "active" });
    expect(s.loader.netOrigins()).toEqual(["https://inbox.example.com"]);
  });

  it("applies a replacement that lands during the load and drops the old origin", async () => {
    const s = setup();
    const started = s.nextBundleRead();
    const done = s.loader.start();
    await started;
    s.grant("host", "https://a.example.com");
    s.grant("host", "https://b.example.com");
    s.bundleReads[0]!.resolve();
    await done;
    expect(s.loader.netOrigins()).toEqual(["https://b.example.com"]);
  });

  it("does not run the plugin before its origins are built, and picks up a grant during the rebuild", async () => {
    const s = setup();
    s.hold();
    const bundle = s.nextBundleRead();
    const firstList = s.nextListRead();
    const done = s.loader.start();
    await bundle;
    s.bundleReads[0]!.resolve();
    await firstList;
    // The rebuild is under way: the plugin is not active and holds no origin yet.
    expect(s.loader.statusOf("inbox-plugin")).toEqual({ state: "off" });
    expect(s.loader.netOrigins()).toEqual([]);
    const secondList = s.nextListRead();
    s.grant("host", "https://late.example.com");
    s.listReads[0]!.resolve();
    await secondList; // a change arrived during the rebuild: it runs again, from storage
    s.listReads[1]!.resolve();
    await done;
    expect(s.loader.statusOf("inbox-plugin")).toEqual({ state: "active" });
    expect(s.loader.netOrigins()).toEqual(["https://late.example.com"]);
  });

  it("keeps the second load's queue when an older load ends", async () => {
    const s = setup();
    const firstRead = s.nextBundleRead();
    const first = s.loader.start();
    await firstRead;
    const secondRead = s.nextBundleRead();
    s.resync(); // the registry changed: a newer load of the same plugin starts
    await secondRead;
    s.bundleReads[0]!.resolve(); // the older load ends (it was replaced)
    await first;
    s.grant("host", "https://queued.example.com");
    s.bundleReads[1]!.resolve();
    await vi.waitFor(() => expect(s.loader.statusOf("inbox-plugin")).toEqual({ state: "active" }));
    expect(s.loader.netOrigins()).toEqual(["https://queued.example.com"]);
  });
});

describe("idle", () => {
  it("waits for a second sync that was started while the first one was still running", async () => {
    const s = setup();
    const firstBundle = s.nextBundleRead();
    const done = s.loader.start();
    await firstBundle;
    const secondBundle = s.nextBundleRead();
    s.resync(); // a registry change during start-up: this sync supersedes the first
    await secondBundle;
    s.bundleReads[0]!.resolve();
    await done; // the first sync returns early, the second is still activating
    let idle = false;
    void s.loader.idle().then(() => (idle = true));
    await Promise.resolve();
    await Promise.resolve();
    expect(idle).toBe(false);
    expect(s.loader.statusOf("inbox-plugin")).not.toEqual({ state: "active" });
    s.bundleReads[1]!.resolve();
    await s.loader.idle();
    expect(s.loader.statusOf("inbox-plugin")).toEqual({ state: "active" });
  });
  it("resolves at once when nothing is running", async () => {
    await expect(setup().loader.idle()).resolves.toBeUndefined();
  });
});

describe("live origin changes", () => {
  const activate = async (s: ReturnType<typeof setup>) => {
    const started = s.nextBundleRead();
    const done = s.loader.start();
    await started;
    s.bundleReads[0]!.resolve();
    await done;
  };

  it("rebuilds one change after another, so the end state is the stored one", async () => {
    const s = setup();
    await activate(s);
    s.hold();
    s.grant("host", "https://a.example.com");
    s.grant("host", "https://b.example.com");
    s.grant("host", null);
    s.grant("host", "https://c.example.com");
    await vi.waitFor(() => expect(s.listReads).toHaveLength(1));
    for (let i = 0; i < 4; i++) {
      await vi.waitFor(() => expect(s.listReads.length).toBeGreaterThan(i));
      s.listReads[i]!.resolve();
    }
    await vi.waitFor(() => expect(s.loader.netOrigins()).toEqual(["https://c.example.com"]));
    expect(s.maxRunning()).toBe(1);
  });

  it("revokes the old origin and tells listeners once the new set is in force", async () => {
    const s = setup();
    await activate(s);
    const seen: string[][] = [];
    s.loader.subscribe(() => seen.push(s.loader.netOrigins()));
    s.grant("host", "https://a.example.com");
    await vi.waitFor(() => expect(seen.at(-1)).toEqual(["https://a.example.com"]));
    s.grant("host", null);
    await vi.waitFor(() => expect(seen.at(-1)).toEqual([]));
    expect(s.revoked).toEqual(["https://a.example.com"]);
  });
});

describe("uninstall", () => {
  it("forgets the declined origin prompts of the plugin and removes it", async () => {
    const s = setup();
    expect(await s.loader.uninstall("inbox-plugin")).toBe(true);
    expect(s.forgotten).toEqual(["inbox-plugin"]);
    expect(s.uninstalled).toEqual(["inbox-plugin"]);
  });
});

describe("a plugin that needs the desktop app", () => {
  it("never runs in a browser tab: it is unavailable, holds no origin and reads no bundle", async () => {
    const s = setup({ desktop: false });
    await s.loader.start();
    expect(s.loader.statusOf("inbox-plugin")).toEqual({
      state: "unavailable",
      reason: "desktop-only",
    });
    expect(s.loader.netOrigins()).toEqual([]);
    expect(s.bundleReads).toHaveLength(0);
  });

  it("an origin granted after the app stops being the desktop app widens nothing", async () => {
    const s = setup({ desktop: true });
    const started = s.nextBundleRead();
    const done = s.loader.start();
    await started;
    s.bundleReads[0]!.resolve();
    await done;
    expect(s.loader.statusOf("inbox-plugin")).toEqual({ state: "active" });
    s.deps.desktop = false; // a browser tab: the change below may come from another tab
    s.grant("host", "https://inbox.example.com");
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(s.loader.netOriginsOf("inbox-plugin")).toEqual([]);
    expect(s.loader.netOrigins()).toEqual([]);
  });
});
