// What a plugin may do on this device: the user's grants (kept in the plugin database, per device, revocable) and the
// permissions in force = requested by the current manifest AND (implicit OR granted). The pure rules are in
// `@postapad/plugin-api`; this module adds the storage and the one decision the rest of the runtime asks for.
import {
  effectivePermissions,
  pendingConsent,
  type ConsentRequest,
  type Permission,
  type PluginGrant,
  type PluginManifest,
} from "@postapad/plugin-api";
import type { PluginDb } from "./idb";

export interface PluginAccess {
  permissions: Set<Permission>;
  net: Set<string>;
  /** What the user still has to approve before the plugin may run. */
  consent: ConsentRequest;
}

const requestedOf = (m: PluginManifest) => ({ permissions: m.permissions, net: m.net });

/** Permissions and origins in force for `manifest` under `grant`, and what is still unapproved. */
export function accessFor(manifest: PluginManifest, grant: PluginGrant | undefined): PluginAccess {
  const eff = effectivePermissions(requestedOf(manifest), grant);
  return { ...eff, consent: pendingConsent(requestedOf(manifest), grant) };
}

export const consentNeeded = (c: ConsentRequest): boolean =>
  c.permissions.length > 0 || c.net.length > 0;

export class PluginGrants {
  constructor(private readonly db: PluginDb) {}

  get(pluginId: string): Promise<PluginGrant | undefined> {
    return this.db.grants.get(pluginId);
  }

  /** Records what the user approved for `manifest`: everything it asks for (the install dialog's "Allow"). */
  async grantAll(manifest: PluginManifest): Promise<PluginGrant> {
    const grant: PluginGrant = {
      pluginId: manifest.id,
      version: manifest.version,
      permissions: [...manifest.permissions],
      net: [...manifest.net],
    };
    await this.db.grants.put(manifest.id, grant);
    return grant;
  }

  /** Records a partial approval (the user unticked some permissions). Permissions not listed stay denied. */
  async grantOnly(
    manifest: PluginManifest,
    permissions: readonly Permission[],
    net: readonly string[],
  ): Promise<PluginGrant> {
    const grant: PluginGrant = {
      pluginId: manifest.id,
      version: manifest.version,
      permissions: manifest.permissions.filter((p) => permissions.includes(p)),
      net: manifest.net.filter((o) => net.includes(o)),
    };
    await this.db.grants.put(manifest.id, grant);
    return grant;
  }

  /** Takes one permission (or one origin) back. Returns the new grant, or undefined when there was none. */
  async revoke(
    pluginId: string,
    what: { permission?: Permission; origin?: string },
  ): Promise<PluginGrant | undefined> {
    const grant = await this.db.grants.get(pluginId);
    if (!grant) return undefined;
    const next: PluginGrant = {
      ...grant,
      permissions: grant.permissions.filter((p) => p !== what.permission),
      net: grant.net.filter((o) => o !== what.origin),
    };
    // Without the `net` permission no origin is reachable, whatever else is listed.
    if (what.permission === "net") next.net = [];
    await this.db.grants.put(pluginId, next);
    return next;
  }

  remove(pluginId: string): Promise<void> {
    return this.db.grants.delete(pluginId);
  }
}
