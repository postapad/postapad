// The network origins a browser tab allows plugins at page start. The loader activates plugins with the same checks
// (enabled, compatible, not desktop-only, approved, `net` granted), so this list is computed from stored state before
// any plugin activates and never depends on start order. Chosen origins (`netUser`) are not part of it: such plugins do
// not run in a tab. While the page runs the set may only shrink.
import type { PluginGrant, PluginManifest } from "@postapad/plugin-api";
import { compatibility, unavailableHere, type PluginRegistry } from "./registry";
import { accessFor, consentNeeded, type PluginAccess } from "./permissions";

export type StartCheck =
  | { kind: "ok"; access: PluginAccess }
  | { kind: "incompatible"; reason: Exclude<ReturnType<typeof compatibility>, "ok"> }
  | { kind: "unavailable" }
  | { kind: "needs-consent" };

/** The checks that decide whether an enabled plugin may start here. The loader and `startOrigins` both use this one. */
export function checkStart(
  manifest: PluginManifest,
  grant: PluginGrant | undefined,
  hostApi: string | undefined,
  desktop?: boolean,
): StartCheck {
  const compat = compatibility(manifest, hostApi);
  if (compat !== "ok") return { kind: "incompatible", reason: compat };
  if (unavailableHere(manifest, desktop)) return { kind: "unavailable" };
  const access = accessFor(manifest, grant);
  if (consentNeeded(access.consent)) return { kind: "needs-consent" };
  return { kind: "ok", access };
}

export async function startOrigins(
  registry: Pick<PluginRegistry, "list" | "grants">,
  hostApi?: string,
  desktop = false,
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const plugin of await registry.list()) {
    if (!plugin.enabled) continue;
    const check = checkStart(
      plugin.manifest,
      await registry.grants.get(plugin.id),
      hostApi,
      desktop,
    );
    if (check.kind !== "ok" || !check.access.permissions.has("net")) continue;
    for (const o of check.access.net) out.add(o);
  }
  return out;
}

/** What the gate may admit in a browser tab: the origins held now that the page started with (null: not known yet). */
export const webGranted = (
  held: readonly string[],
  ceiling: ReadonlySet<string> | null,
): string[] => (ceiling === null ? [] : held.filter((o) => ceiling.has(o)));

/** Removes from the ceiling every origin that was held before this change and is not held now. */
export function shrinkCeiling(
  ceiling: Set<string>,
  before: ReadonlySet<string>,
  now: ReadonlySet<string>,
): void {
  for (const o of before) if (!now.has(o)) ceiling.delete(o);
}

/** Drops from the ceiling every origin no plugin holds after the start (a damaged bundle, a plugin switched off meanwhile). */
export function trimCeiling(ceiling: Set<string>, held: readonly string[]): void {
  const now = new Set(held);
  for (const o of [...ceiling]) if (!now.has(o)) ceiling.delete(o);
}
