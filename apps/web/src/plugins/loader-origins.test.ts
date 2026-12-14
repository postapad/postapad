// A user origin that is granted while a plugin loads is applied once the plugin is active.
import { describe, expect, it } from "vitest";
import { PluginLoader } from "./loader";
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

function setup() {
  const listeners = new Set<(c: UserOriginChange) => void>();
  const stored: Record<string, string> = {};
  let releaseRead: () => void = () => undefined;
  let readStarted: () => void = () => undefined;
  const started = new Promise<void>((r) => (readStarted = r));
  const gate = new Promise<void>((r) => (releaseRead = r));
  const revoked: string[] = [];
  const plugin = { id: manifest.id, version: manifest.version, enabled: true, manifest };
  const registry = {
    subscribe: () => () => undefined,
    list: () => Promise.resolve([plugin]),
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
      // Reads the value as it was when the read began, then waits: a change lands in between.
      get: async (_id: string, slot: string) => {
        const seen = stored[slot] ?? null;
        readStarted();
        await gate;
        return seen;
      },
      list: () => Promise.resolve({ ...stored }),
    },
    readBundle: () =>
      Promise.resolve({ ok: true, plugin, main: new Uint8Array(), files: new Map() }),
  } as unknown as PluginRegistry;
  const broker = {
    forgetDeclined: () => undefined,
    revokeOrigin: (_id: string, o: string) => revoked.push(o),
  } as unknown as Broker;
  const loader = new PluginLoader({
    registry,
    broker,
    createNotes: () => Promise.resolve({ group: "g", ids: [] }),
  });
  const grant = (slot: string, origin: string) => {
    const previous = stored[slot] ?? null;
    stored[slot] = origin;
    for (const fn of listeners) fn({ pluginId: manifest.id, slot, previous, current: origin });
  };
  return { loader, started, releaseRead, grant, revoked };
}

describe("origin grants while a plugin loads", () => {
  it("applies a grant that lands during the load", async () => {
    const { loader, started, releaseRead, grant } = setup();
    const done = loader.start();
    await started;
    grant("host", "https://inbox.example.com");
    releaseRead();
    await done;
    expect(loader.statusOf("inbox-plugin")).toEqual({ state: "active" });
    expect(loader.netOrigins()).toEqual(["https://inbox.example.com"]);
  });

  it("applies a replacement that lands during the load and drops the old origin", async () => {
    const { loader, started, releaseRead, grant } = setup();
    const done = loader.start();
    await started;
    grant("host", "https://a.example.com");
    grant("host", "https://b.example.com");
    releaseRead();
    await done;
    expect(loader.netOrigins()).toEqual(["https://b.example.com"]);
  });
});
