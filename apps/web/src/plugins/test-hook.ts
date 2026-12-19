// Browser-test builds only (VITE_E2E=1, imported behind that flag by main.tsx): installs, enables and runs a test plugin
// through the real runtime (registry, loader, broker), and reads what it stored. Nothing here exists in normal builds.
import { fileHash, type JsonValue, type Permission } from "@postapad/plugin-api";
import { seedFromApp } from "./bundled";
import { idbPluginDb } from "./idb";
import { names } from "../profiles/active";
import { getText, openNote } from "../notes/store";
import { getPluginRuntime } from "./runtime";

const PLUGIN_ID = "e2e-runtime";

export interface RuntimeTestOptions {
  permissions?: Permission[];
  /** Local id(s) of the commands the plugin handles (they are declared in the manifest). */
  command?: string | string[];
  /** API version the manifest declares (default 1.0). */
  api?: string;
  /** Origins for the `net` permission (add "net" to `permissions` too). */
  net?: string[];
  /** Slots for origins the user chooses (needs api 1.1 and the `net` permission). */
  netUser?: { id: string; label: string | Record<string, string> }[];
  /** Views the manifest declares (API 1.2 adds `toolbar`). */
  views?: { id: string; title: string; placement: string[]; toolbar?: boolean; icon?: unknown }[];
  /** A settings page (API 1.2); the title is optional. */
  settings?: { title?: string };
  /** Keep the hidden background frame open while the plugin runs (API 1.2; needs `net` and an origin). */
  background?: boolean;
}

async function runtime() {
  for (let i = 0; i < 100; i++) {
    const rt = getPluginRuntime();
    if (rt) return rt;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("the plugin runtime did not start");
}

export function installPluginRuntimeTestHook(): void {
  (window as unknown as Record<string, unknown>).__postapadPlugins = {
    /** True once the runtime is running (false in safe mode). */
    running: () => getPluginRuntime() !== null,
    install: async (source: string, o: RuntimeTestOptions = {}): Promise<string> => {
      const rt = await runtime();
      const main = new TextEncoder().encode(source);
      const manifest = {
        manifestVersion: 1,
        id: PLUGIN_ID,
        name: { en: "Runtime probe" },
        description: { en: "Browser-test plugin" },
        version: "1.0.0",
        api: o.api ?? "1.0",
        publisher: "e2e",
        license: "MIT",
        main: "main.js",
        permissions: ["storage", ...(o.permissions ?? [])],
        net: o.net ?? [],
        ...(o.netUser ? { netUser: o.netUser } : {}),
        contributes: {
          ...(o.command
            ? {
                commands: [o.command].flat().map((id) => ({ id, title: { en: `Probe ${id}` } })),
              }
            : {}),
          ...(o.views
            ? {
                views: o.views.map((v) => ({
                  id: v.id,
                  title: { en: v.title },
                  placement: v.placement,
                  ...(v.toolbar === undefined ? {} : { toolbar: v.toolbar }),
                  ...(v.icon === undefined ? {} : { icon: v.icon }),
                })),
              }
            : {}),
          ...(o.settings
            ? { settings: o.settings.title ? { title: { en: o.settings.title } } : {} }
            : {}),
          ...(o.background ? { background: true } : {}),
        },
        files: { "main.js": await fileHash(main) },
      };
      const r = await rt.registry.install({
        manifest: new TextEncoder().encode(JSON.stringify(manifest)),
        files: new Map([["main.js", main]]),
        signerKey: null,
        signedByPostapad: false,
      });
      if (!r.ok) throw new Error(JSON.stringify(r.refusal));
      await rt.registry.grants.grantAll(r.plugin.manifest);
      return PLUGIN_ID;
    },
    enable: async (id: string): Promise<string> => (await runtime()).registry.enable(id),
    disable: async (id: string): Promise<boolean> => (await runtime()).registry.disable(id),
    status: async (id: string): Promise<string> => (await runtime()).loader.statusOf(id).state,
    data: async (id: string, key: string): Promise<JsonValue | null> =>
      (await runtime()).storage.get(id, key),
    /** Installed plugins: id, version, on/off and whether the Postapad key signed them. */
    installed: async (): Promise<
      { id: string; version: string; enabled: boolean; signedByPostapad: boolean }[]
    > =>
      (await (await runtime()).registry.list()).map((p) => ({
        id: p.id,
        version: p.version,
        enabled: p.enabled,
        signedByPostapad: p.signedByPostapad,
      })),
    uninstall: async (id: string): Promise<boolean> => (await runtime()).registry.uninstall(id),
    /** Runs the bundled-plugin seeding again, as the next start would; returns what it did per plugin. */
    reseed: async (): Promise<Record<string, string>> => {
      const rt = await runtime();
      return Object.fromEntries(await seedFromApp(rt.registry, idbPluginDb(names().pluginsDb)));
    },
    /** The stored text of a note (what is saved, not what the editor shows). */
    noteText: async (id: string): Promise<string> => (await getText(id)).text,
    openNote: async (id: string): Promise<void> => {
      await openNote(id);
    },
    /** What Settings > Plugins > Remove does for a chosen server address. */
    removeUserOrigin: async (id: string, slot: string): Promise<void> => {
      await (await runtime()).registry.userOrigins.remove(id, slot);
    },
    /** Makes the plugin list throw while it renders (tests the Settings section fallback). */
    breakRender: async (): Promise<void> => {
      const rt = await runtime();
      rt.loader.statusOf = () => {
        throw new Error("render is broken");
      };
    },
    runCommand: async (id: string, local: string): Promise<void> => {
      await (await runtime()).loader.runCommand(id, local);
    },
  };
}
