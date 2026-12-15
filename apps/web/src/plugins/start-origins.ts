// The network origins a browser tab allows plugins at page start. The loader activates plugins with the same checks
// (enabled, compatible, not desktop-only, approved, `net` granted), so this list is computed from stored state before
// any plugin activates and never depends on start order. Chosen origins (`netUser`) are not part of it: such plugins do
// not run in a tab. While the page runs the set may only shrink.
import { compatibility, unavailableHere, type PluginRegistry } from "./registry";
import { accessFor, consentNeeded } from "./permissions";

export async function startOrigins(
  registry: Pick<PluginRegistry, "list" | "grants">,
  hostApi?: string,
  desktop = false,
): Promise<Set<string>> {
  const out = new Set<string>();
  for (const plugin of await registry.list()) {
    if (!plugin.enabled) continue;
    if (compatibility(plugin.manifest, hostApi) !== "ok") continue;
    if (unavailableHere(plugin.manifest, desktop)) continue;
    const access = accessFor(plugin.manifest, await registry.grants.get(plugin.id));
    if (consentNeeded(access.consent) || !access.permissions.has("net")) continue;
    for (const o of access.net) out.add(o);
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
