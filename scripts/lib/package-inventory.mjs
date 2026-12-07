// The npm packages a workspace ships at runtime, as a sorted list of unique "name@version" strings (scoped names
// keep their @scope). Built on the production-tree walk, so it reads only package-lock.json: no network, no
// installed node_modules. Workspace packages are our own code and are not listed.
import { collectProductionPackages } from "./production-tree.mjs";

/** Lock keys of the workspaces whose bundle ships in the web app. */
export const WEB_ROOTS = ["apps/web"];

/**
 * @param {{ packages: Record<string, any> }} lock parsed package-lock.json (lockfileVersion 2 or 3)
 * @param {string[] | null} [onlyRoots] limit the walk to these workspaces
 * @returns {string[]}
 */
export function runtimePackageList(lock, onlyRoots = WEB_ROOTS) {
  const ids = new Set();
  for (const p of collectProductionPackages(lock, onlyRoots)) {
    // Workspace links are skipped by the walk; an entry without a version cannot be listed.
    if (p.entry.link || !p.version) continue;
    ids.add(`${p.name}@${p.version}`);
  }
  return [...ids].sort();
}
