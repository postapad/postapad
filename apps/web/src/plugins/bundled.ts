// First-party plugins that ship inside the app: on a device's first run (and when a newer package ships) their signed
// packages are read from /plugins/, checked against the pinned hash and the Postapad plugin key, and installed through
// the registry. What the user did afterwards is final: a plugin they uninstalled is never brought back, and one they
// turned off is never turned on (an update keeps the on/off state). Nothing here touches the network beyond this app's
// own files.
import { networkFetch } from "../net/network";
import type { PluginDb } from "./idb";
import { dataKey } from "./idb";
import type { PluginRegistry } from "./registry";
import { sha256Hex, readPackage } from "./ui/package";
import { checkSignature } from "./ui/signature";
import { compareVersions } from "./versions";
import { POSTAPAD_PLUGIN_KEY_IDS } from "./ui/trusted-keys";

/** Key id of the test key that browser-test builds (VITE_E2E=1) trust. Not a secret; production builds ignore it. */
export const E2E_PLUGIN_KEY_ID = "763182491342d1e1ae349649dddedfddb1582987c1dd8df5282197aec3832c9e";

/** One line of `plugins.lock.json`. */
export interface LockEntry {
  id: string;
  version: string;
  /** SHA-256 of the package file, lower-case hex. */
  sha256: string;
  /** File name under /plugins/. */
  source: string;
}

export interface BundledLock {
  schema: 1;
  plugins: LockEntry[];
}

export type SeedOutcome = "installed" | "updated" | "kept" | "removed-by-user" | "failed";

export interface SeedDeps {
  registry: PluginRegistry;
  db: PluginDb;
  lock: BundledLock;
  /** The bytes of a package file, or null when it cannot be read. */
  fetchPackage: (source: string) => Promise<Uint8Array | null>;
  /** Key ids that count as Postapad's. */
  trusted: readonly string[];
}

/** Where the app remembers which version of each bundled plugin it has already offered on this device. */
const SEEDED_OWNER = "_bundled";
const seededKey = (id: string) => dataKey(SEEDED_OWNER, id);

export { compareVersions };

/** The key ids this build trusts. */
export function trustedKeyIds(): readonly string[] {
  return import.meta.env.VITE_E2E
    ? [...POSTAPAD_PLUGIN_KEY_IDS, E2E_PLUGIN_KEY_ID]
    : POSTAPAD_PLUGIN_KEY_IDS;
}

/** Validates the shape of the lock file the build shipped. */
export function parseBundledLock(value: unknown): BundledLock | null {
  const o = value as { schema?: unknown; plugins?: unknown } | null;
  if (o?.schema !== 1 || !Array.isArray(o.plugins)) return null;
  const out: LockEntry[] = [];
  for (const p of o.plugins as Partial<LockEntry>[]) {
    if (
      typeof p.id !== "string" ||
      typeof p.source !== "string" ||
      !/^\d+\.\d+\.\d+$/.test(p.version ?? "") ||
      !/^[0-9a-f]{64}$/.test(p.sha256 ?? "") ||
      p.source !== `${p.id}-${p.version}.postapad-plugin`
    )
      return null;
    out.push({ id: p.id, version: p.version!, sha256: p.sha256!, source: p.source });
  }
  return { schema: 1, plugins: out };
}

async function installEntry(deps: SeedDeps, e: LockEntry): Promise<boolean> {
  const bytes = await deps.fetchPackage(e.source);
  if (!bytes || (await sha256Hex(bytes)) !== e.sha256) return false;
  const pkg = await readPackage(bytes);
  const sig = await checkSignature(pkg.manifest, pkg.signature, deps.trusted);
  if (!sig.ok || !sig.signedByPostapad) return false;
  const r = await deps.registry.install({
    manifest: pkg.manifest,
    files: pkg.files,
    signerKey: sig.signerKey,
    signedByPostapad: true,
  });
  if (!r.ok) return false;
  return r.plugin.id === e.id && r.plugin.version === e.version;
}

/**
 * Installs or updates the bundled plugins that need it. Never throws: a plugin that cannot be installed (bad hash,
 * unsigned, refused) is skipped and reported as "failed". Rules per plugin:
 * - never offered on this device and not installed: install it (it starts off, like any new plugin);
 * - offered before and now not installed: the user removed it, leave it removed;
 * - installed at an older version than the lock (and it is Postapad's own): update it, keeping its on/off state;
 * - otherwise leave it.
 */
export async function seedBundledPlugins(deps: SeedDeps): Promise<Map<string, SeedOutcome>> {
  const result = new Map<string, SeedOutcome>();
  for (const e of deps.lock.plugins) {
    try {
      const seeded = (await deps.db.data.get(seededKey(e.id))) as { version?: string } | undefined;
      const installed = await deps.db.plugins.get(e.id);
      const remember = () => deps.db.data.put(seededKey(e.id), { version: e.version });
      if (!installed) {
        if (seeded) {
          // The user uninstalled it. A newer version is remembered as seen, so it is not offered again either.
          if (seeded.version !== e.version) await remember();
          result.set(e.id, "removed-by-user");
          continue;
        }
        if (await installEntry(deps, e)) {
          await remember();
          result.set(e.id, "installed");
        } else result.set(e.id, "failed");
        continue;
      }
      if (installed.signedByPostapad && compareVersions(installed.version, e.version) < 0) {
        if (await installEntry(deps, e)) {
          await remember();
          result.set(e.id, "updated");
        } else result.set(e.id, "failed");
        continue;
      }
      if (!seeded) await remember(); // installed by hand first: do not install over the user's choices later
      result.set(e.id, "kept");
    } catch {
      result.set(e.id, "failed");
    }
  }
  return result;
}

/** Reads the lock the build shipped (`/plugins/bundled.json`); null when this build has none. */
export async function loadBundledLock(
  base: string = import.meta.env.BASE_URL,
): Promise<BundledLock | null> {
  try {
    const r = await networkFetch(`${base}plugins/bundled.json`, { cache: "no-cache" });
    if (!r.ok) return null;
    return parseBundledLock(await r.json());
  } catch {
    return null;
  }
}

export async function fetchBundledPackage(
  source: string,
  base: string = import.meta.env.BASE_URL,
): Promise<Uint8Array | null> {
  try {
    const r = await networkFetch(`${base}plugins/${source}`);
    return r.ok ? new Uint8Array(await r.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

/** Seeds this device's plugin database from the app's own bundled packages. */
export async function seedFromApp(
  registry: PluginRegistry,
  db: PluginDb,
): Promise<Map<string, SeedOutcome>> {
  const lock = await loadBundledLock();
  if (!lock) return new Map();
  return seedBundledPlugins({
    registry,
    db,
    lock,
    fetchPackage: fetchBundledPackage,
    trusted: trustedKeyIds(),
  });
}
