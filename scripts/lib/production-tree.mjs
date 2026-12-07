// Walks the production dependency tree of every npm workspace using a package-lock.json (v2/v3)
// `packages` map. Pure: takes the parsed lock object, performs no I/O.

/**
 * Resolve `name` as seen from the lock entry `fromKey`, following Node's lookup order:
 * <fromKey>/node_modules/name, then each ancestor, finally the root node_modules.
 * Returns the lock key or null.
 */
export function resolveLockKey(packages, fromKey, name) {
  let base = fromKey;
  for (;;) {
    const prefix = base === "" ? "" : `${base}/`;
    const candidate = `${prefix}node_modules/${name}`;
    if (Object.hasOwn(packages, candidate)) return candidate;
    if (base === "") return null;
    const idx = base.lastIndexOf("node_modules/");
    // "a/node_modules/b" -> "a"; "node_modules/b" -> ""; a workspace dir like "apps/web" -> ""
    base = idx > 0 ? base.slice(0, idx - 1) : "";
  }
}

/** Package name for a lock key such as "node_modules/@scope/pkg/node_modules/x" -> "x". */
export function nameFromLockKey(key) {
  const idx = key.lastIndexOf("node_modules/");
  return idx === -1 ? key : key.slice(idx + "node_modules/".length);
}

/**
 * Production packages reachable from every workspace (including the root package).
 * Roots are the lock entries that are not inside node_modules (the root "" and the workspace
 * directories). Their `dependencies`, `optionalDependencies` and `peerDependencies` are followed
 * transitively; devDependencies are not. Workspace symlinks (`link: true`) are skipped because
 * their source directory is itself a root.
 *
 * `onlyRoots` (optional array of lock keys such as ["apps/web"]) limits the walk to those workspaces.
 *
 * Returns [{ key, name, version, entry }] sorted by key.
 * Throws if a required dependency cannot be resolved (lock is inconsistent).
 */
export function collectProductionPackages(lock, onlyRoots = null) {
  const packages = lock?.packages;
  if (!packages || typeof packages !== "object") {
    throw new Error("package-lock.json has no `packages` map (lockfileVersion 2 or 3 required)");
  }

  const visited = new Map(); // key -> entry
  const queue = [];

  for (const [key, entry] of Object.entries(packages)) {
    if (key.includes("node_modules/") || entry.link) continue;
    if (onlyRoots && !onlyRoots.includes(key)) continue;
    queue.push({ fromKey: key, entry, rootOf: key });
  }

  while (queue.length > 0) {
    const { fromKey, entry, rootOf } = queue.shift();
    const edges = [];
    for (const [name, range] of Object.entries(entry.dependencies ?? {})) {
      edges.push({ name, optional: false, range });
    }
    for (const [name, range] of Object.entries(entry.optionalDependencies ?? {})) {
      edges.push({ name, optional: true, range });
    }
    for (const [name, range] of Object.entries(entry.peerDependencies ?? {})) {
      const meta = entry.peerDependenciesMeta?.[name];
      edges.push({ name, optional: Boolean(meta?.optional), range });
    }

    for (const edge of edges) {
      const key = resolveLockKey(packages, fromKey, edge.name);
      if (key === null) {
        if (edge.optional) continue;
        throw new Error(
          `unresolved dependency "${edge.name}@${edge.range}" required by "${rootOf || "(root)"}"`,
        );
      }
      if (visited.has(key)) continue;
      const target = packages[key];
      if (target.link) continue;
      visited.set(key, target);
      queue.push({ fromKey: key, entry: target, rootOf });
    }
  }

  return [...visited.entries()]
    .map(([key, entry]) => ({
      key,
      name: nameFromLockKey(key),
      version: entry.version ?? "",
      entry,
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
