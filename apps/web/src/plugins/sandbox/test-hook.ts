// Browser-test builds only (VITE_E2E=1, imported behind that flag by main.tsx): starts a plugin frame from code the test
// supplies, with a tiny in-memory `storage` so the test plugin can report what it observed. Nothing here exists in
// normal builds.
import {
  effectivePermissions,
  RpcFailure,
  validateManifest,
  type ForwardedKey,
  type JsonValue,
  type Permission,
} from "@postapad/plugin-api";
import { createPluginFrame, type PluginFrame } from "./frame";
import { PLUGIN_HOST_DOCUMENT } from "./host-document";
import type { StopReason } from "./transport";

interface Entry {
  frame: PluginFrame;
  storage: Map<string, JsonValue>;
  calls: { method: string; error?: string }[];
  keys: ForwardedKey[];
  errors: string[];
  stopped: StopReason | null;
}

export interface StartOptions {
  /** Permissions requested and granted besides `storage`. */
  permissions?: Permission[];
  background?: boolean;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
  let bin = "";
  for (const b of digest) bin += String.fromCharCode(b);
  return `sha256-${btoa(bin)}`;
}

function holder(): HTMLElement {
  const el = document.createElement("div");
  el.dataset.testid = "plugin-test-holder";
  Object.assign(el.style, {
    position: "fixed",
    left: "20px",
    bottom: "20px",
    width: "320px",
    height: "160px",
    zIndex: "2147483647",
    background: "white",
  });
  document.body.append(el);
  return el;
}

export function installPluginSandboxTestHook(): void {
  const entries: Entry[] = [];

  const start = async (source: string, so: StartOptions = {}): Promise<number> => {
    const code = new TextEncoder().encode(source);
    const permissions: Permission[] = ["storage", ...(so.permissions ?? [])];
    const checked = validateManifest({
      manifestVersion: 1,
      id: "e2e-probe",
      name: { en: "Probe" },
      description: { en: "Browser-test plugin" },
      version: "1.0.0",
      api: "1.0",
      publisher: "e2e",
      license: "MIT",
      main: "main.js",
      permissions,
      net: [],
      contributes: so.background
        ? { commands: [{ id: "probe", title: { en: "Probe" } }] }
        : { views: [{ id: "probe", title: { en: "Probe" }, placement: ["side"] }] },
      files: { "main.js": await sha256(code) },
    });
    if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
    const manifest = checked.manifest;
    const eff = effectivePermissions(manifest, { permissions, net: [] });
    const index = entries.length;
    let resolveReady!: () => void;
    let rejectReady!: (e: Error) => void;
    const ready = new Promise<void>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    const entry: Entry = {
      storage: new Map(),
      calls: [],
      keys: [],
      errors: [],
      stopped: null,
      frame: null as unknown as PluginFrame,
    };
    entry.frame = createPluginFrame({
      manifest,
      permissions: eff.permissions,
      net: eff.net,
      surface: so.background
        ? { kind: "background" }
        : { kind: "view", id: "probe", placement: "side" },
      locale: () => document.documentElement.lang || "en",
      theme: () => ({ scheme: "light", tokens: { "--test": "1" } }),
      container: holder(),
      code,
      title: "Probe plugin",
      handle: (method, params) => {
        entry.calls.push({ method });
        const p = params as { key?: string; value?: JsonValue; prefix?: string };
        switch (method) {
          case "storage.get":
            return { value: entry.storage.get(p.key!) ?? null };
          case "storage.set":
            entry.storage.set(p.key!, p.value!);
            return {};
          case "storage.delete":
            entry.storage.delete(p.key!);
            return {};
          case "storage.list":
            return { keys: [...entry.storage.keys()].sort() };
          default:
            throw new RpcFailure("unavailable", method);
        }
      },
      onReady: () => {
        resolveReady();
      },
      onKey: (key) => entry.keys.push(key),
      onPluginError: (message) => entry.errors.push(message),
      onStop: (reason) => {
        entry.stopped = reason;
        rejectReady(new Error(`stopped: ${reason}`));
      },
    });
    entries.push(entry);
    await ready;
    return index;
  };

  const get = (i: number): Entry => {
    const e = entries[i];
    if (!e) throw new Error(`no plugin frame ${i}`);
    return e;
  };

  (window as unknown as Record<string, unknown>).__postapadPluginTest = {
    start,
    storage: (i: number) => Object.fromEntries(get(i).storage),
    keys: (i: number) => get(i).keys.slice(),
    errors: (i: number) => get(i).errors.slice(),
    stopped: (i: number) => get(i).stopped,
    attached: (i: number) => get(i).frame.element.isConnected,
    hidden: (i: number) => get(i).frame.element.hidden,
    run: (i: number, id: string) =>
      get(i)
        .frame.connection.request("command.run", { id })
        .then(
          () => "ok",
          (e: unknown) => (e instanceof RpcFailure ? e.code : String(e)),
        ),
    close: (i: number) => {
      get(i).frame.close();
    },
    /**
     * A bare srcdoc frame with the host document, made around the app's safe-mode guard, given a broken bundle:
     * "booted" when its boot script ran (it reports the import error on the port), "silent" when the CSP stopped it.
     */
    rawFrame: () =>
      new Promise<"booted" | "silent">((resolve) => {
        const f = document.createElement("iframe");
        f.setAttribute("sandbox", "allow-scripts");
        f.srcdoc = PLUGIN_HOST_DOCUMENT;
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          resolve("booted");
        };
        f.addEventListener(
          "load",
          () => {
            const code = new TextEncoder().encode("this is not javascript (").buffer;
            f.contentWindow?.postMessage({ postapad: "plugin-init", code }, "*", [ch.port2, code]);
            setTimeout(() => {
              resolve("silent");
            }, 3000);
          },
          { once: true },
        );
        document.body.append(f);
      }),
  };
}
