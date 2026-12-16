// The installed plugins of this device: install (validate, verify every file hash, check who may use the id), update
// (keeps data; a plugin whose permissions grew stays off until the user approves them), enable, disable, uninstall
// (code gone, data kept) and the integrity-checked read of a bundle for the loader. Records and code live in the plugin
// database (`idb.ts`); grants in `permissions.ts`.
import { log } from "../debug/log";
import { detectDesktop } from "../platform";
import { UserOrigins, type OriginChannel } from "./user-origins";
import {
  checkApiCompatibility,
  checkInstallIdentity,
  parseManifest,
  verifyBundle,
  type BundleIssue,
  type ConsentRequest,
  type ManifestIssue,
  type PluginManifest,
} from "@postapad/plugin-api";
import { dataKey, dataPrefix, type PluginDb, type StoredPlugin } from "./idb";
import { accessFor, consentNeeded, PluginGrants } from "./permissions";
import { compareVersions } from "./versions";

export interface InstallInput {
  /** The bytes of `manifest.json`. */
  manifest: Uint8Array;
  /** The other files of the package by path: every file the manifest lists, optionally `LICENSE` and `signature`. */
  files: ReadonlyMap<string, Uint8Array>;
  /** Key id of the verified signature; null for an unsigned package. The caller verifies the signature. */
  signerKey: string | null;
  /** The signature is the Postapad plugin key's. */
  signedByPostapad: boolean;
  /** The user confirmed installing a version older than the installed one. */
  allowDowngrade?: boolean;
  /** The user confirmed deleting the data an earlier plugin of another publisher left under this id. */
  discardRetainedData?: boolean;
}

export type Refusal =
  | { kind: "manifest"; issues: ManifestIssue[] }
  | { kind: "bundle"; issues: BundleIssue[] }
  | { kind: "reserved-id" }
  | { kind: "different-signer" }
  /** Older than the installed copy; `installed` is the installed version. Install again with `allowDowngrade`. */
  | { kind: "downgrade"; installed: string }
  /** Data of an uninstalled plugin of another publisher sits under this id. Install again with `discardRetainedData`. */
  | { kind: "retained-data" };

export type InstallResult =
  | {
      ok: true;
      plugin: StoredPlugin;
      /** The copy this install replaced, if any. */
      replaced: StoredPlugin | null;
      /** What the user must approve before the plugin may be enabled. */
      consent: ConsentRequest;
      warnings: ManifestIssue[];
    }
  | { ok: false; refusal: Refusal };

export type EnableResult = "ok" | "not-found" | "needs-consent" | "incompatible" | "unavailable";

export type BundleResult =
  | { ok: true; plugin: StoredPlugin; files: Map<string, Uint8Array>; main: Uint8Array }
  | { ok: false; reason: "not-found" | "missing-code" | "integrity"; issues?: BundleIssue[] };

/** Whether this host can run the manifest's API version; the reason when it cannot. */
/**
 * True when the plugin cannot run in a browser tab: it needs a server the user chooses (`netUser`, which also means
 * `net.socket` for the plugins that use one). On the web a new origin would have to widen the page's network policy
 * while the page runs, which no page script may do, so these plugins are desktop-only.
 */
export const needsDesktop = (manifest: PluginManifest): boolean => manifest.netUser.length > 0;

/** True when the plugin cannot run here: it needs the desktop app and this is a browser tab. */
export const unavailableHere = (
  manifest: PluginManifest,
  desktop: boolean = detectDesktop(globalThis) !== null,
): boolean => !desktop && needsDesktop(manifest);

export function compatibility(
  manifest: PluginManifest,
  hostApi?: string,
): "ok" | "host-too-old" | "host-too-new" | "malformed" {
  const c = checkApiCompatibility(manifest.api, hostApi);
  return c.ok ? "ok" : c.reason;
}

/**
 * Who a plugin's retained data belongs to once the plugin is uninstalled (the data is keyed by plugin id, and the id
 * is free again after the uninstall). Kept in the data store under a reserved owner that no plugin id can equal.
 */
const OWNER_MARK = "\u0000owner";
const ownerKey = (id: string): string => dataKey(OWNER_MARK, id);

export class PluginRegistry {
  private readonly listeners = new Set<() => void>();
  /** The origins users chose for plugins (`netUser` slots). */
  readonly userOrigins: UserOrigins;

  constructor(
    private readonly db: PluginDb,
    readonly grants: PluginGrants = new PluginGrants(db),
    private readonly now: () => number = Date.now,
    originsChannel: OriginChannel | null = null,
  ) {
    this.userOrigins = new UserOrigins(db.data, originsChannel);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    this.listeners.forEach((fn) => fn());
  }

  async list(): Promise<StoredPlugin[]> {
    const rows = await this.db.plugins.entries();
    return rows.map(([, p]) => p).sort((a, b) => a.id.localeCompare(b.id));
  }

  get(id: string): Promise<StoredPlugin | undefined> {
    return this.db.plugins.get(id);
  }

  /**
   * Whether installing this id from this signer would meet data an uninstalled plugin of another publisher left under
   * the id. Nothing from that data is ever given to the new plugin unless the user agrees to delete it first.
   */
  async retainedDataConflict(id: string, signerKey: string | null): Promise<boolean> {
    if (await this.db.plugins.get(id)) return false;
    const mark = (await this.db.data.get(ownerKey(id))) as { signerKey: string | null } | undefined;
    if (!mark || mark.signerKey === signerKey) return false;
    return (await this.db.data.keys(dataPrefix(id))).length > 0;
  }

  /**
   * Installs or updates a plugin from a package. Nothing is stored unless the manifest is valid, every file matches
   * its hash and the id may be used by this signer. The plugin starts disabled on a new install; an update keeps its
   * on/off state unless it now asks for permissions the user has not approved.
   */
  async install(input: InstallInput): Promise<InstallResult> {
    log.info("plugin", "install: store", {
      files: input.files.size,
      signedByPostapad: input.signedByPostapad,
    });
    const r = await this.installInner(input);
    if (r.ok)
      log.info("plugin", "install: stored", {
        id: r.plugin.id,
        version: r.plugin.version,
        replaced: r.replaced !== null,
      });
    else log.warn("plugin", "install: refused", { kind: r.refusal.kind });
    return r;
  }

  private async installInner(input: InstallInput): Promise<InstallResult> {
    const parsed = parseManifest(input.manifest);
    if (!parsed.ok) return { ok: false, refusal: { kind: "manifest", issues: parsed.errors } };
    const manifest = parsed.manifest;
    const issues = await verifyBundle(manifest, input.files);
    if (issues.length > 0) return { ok: false, refusal: { kind: "bundle", issues } };
    const installed = await this.db.plugins.get(manifest.id);
    const identity = checkInstallIdentity({
      id: manifest.id,
      signerKey: input.signerKey,
      signedByPostapad: input.signedByPostapad,
      ...(installed ? { installed: { signerKey: installed.signerKey } } : {}),
    });
    if (!identity.ok) return { ok: false, refusal: { kind: identity.reason } };
    if (
      installed &&
      compareVersions(installed.version, manifest.version) > 0 &&
      !input.allowDowngrade
    ) {
      return { ok: false, refusal: { kind: "downgrade", installed: installed.version } };
    }
    if (await this.retainedDataConflict(manifest.id, input.signerKey)) {
      if (!input.discardRetainedData) return { ok: false, refusal: { kind: "retained-data" } };
      await this.db.data.deletePrefix(dataPrefix(manifest.id));
    }
    if (!installed) await this.db.data.delete(ownerKey(manifest.id));

    const files: Record<string, Uint8Array> = {};
    for (const path of Object.keys(manifest.files)) files[path] = input.files.get(path)!.slice();
    await this.db.code.put(manifest.id, { files });

    const grant = await this.grants.get(manifest.id);
    const access = accessFor(manifest, grant);
    const consent = access.consent;
    const plugin: StoredPlugin = {
      id: manifest.id,
      version: manifest.version,
      manifest,
      enabled: installed ? installed.enabled && !consentNeeded(consent) : false,
      signerKey: input.signerKey,
      signedByPostapad: input.signedByPostapad,
      installedAt: this.now(),
    };
    await this.db.plugins.put(manifest.id, plugin);
    this.changed();
    return { ok: true, plugin, replaced: installed ?? null, consent, warnings: parsed.warnings };
  }

  /** Turns a plugin on. Refused while the manifest asks for something the user has not approved. */
  async enable(
    id: string,
    hostApi?: string,
    desktop: boolean = detectDesktop(globalThis) !== null,
  ): Promise<EnableResult> {
    const result = await this.enableInner(id, hostApi, desktop);
    log.info("plugin", "enable", { id, result });
    return result;
  }

  private async enableInner(
    id: string,
    hostApi?: string,
    desktop: boolean = detectDesktop(globalThis) !== null,
  ): Promise<EnableResult> {
    const plugin = await this.db.plugins.get(id);
    if (!plugin) return "not-found";
    if (compatibility(plugin.manifest, hostApi) !== "ok") return "incompatible";
    if (unavailableHere(plugin.manifest, desktop)) return "unavailable";
    const access = accessFor(plugin.manifest, await this.grants.get(id));
    if (consentNeeded(access.consent)) return "needs-consent";
    if (!plugin.enabled) {
      await this.db.plugins.put(id, { ...plugin, enabled: true });
      this.changed();
    }
    return "ok";
  }

  async disable(id: string): Promise<boolean> {
    log.info("plugin", "disable", { id });
    const plugin = await this.db.plugins.get(id);
    if (!plugin) return false;
    if (plugin.enabled) {
      await this.db.plugins.put(id, { ...plugin, enabled: false });
      this.changed();
    }
    return true;
  }

  /**
   * Removes the code, the record and the grant. The plugin's data stays until the user removes it, and is remembered
   * as the signer's: a plugin of another publisher that takes the same id later does not get it (see `install`).
   */
  async uninstall(id: string): Promise<boolean> {
    log.info("plugin", "uninstall", { id });
    const plugin = await this.db.plugins.get(id);
    if (!plugin) return false;
    await this.db.data.put(ownerKey(id), { signerKey: plugin.signerKey });
    await this.db.plugins.delete(id);
    await this.db.code.delete(id);
    await this.grants.remove(id);
    // The plugin loses every origin the user chose for it with the plugin.
    await this.userOrigins.removeAll(id);
    this.changed();
    return true;
  }

  /** The stored bundle of a plugin with every file hash checked again; nothing runs from a bundle that fails. */
  async readBundle(id: string): Promise<BundleResult> {
    const plugin = await this.db.plugins.get(id);
    if (!plugin) return { ok: false, reason: "not-found" };
    const code = await this.db.code.get(id);
    if (!code) return { ok: false, reason: "missing-code" };
    const files = new Map(Object.entries(code.files));
    const issues = await verifyBundle(plugin.manifest, files);
    if (issues.length > 0) return { ok: false, reason: "integrity", issues };
    return { ok: true, plugin, files, main: files.get(plugin.manifest.main)! };
  }
}
