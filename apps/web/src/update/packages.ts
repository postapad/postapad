// Package changes between the running release and an update: which npm packages (third-party code) the update adds,
// upgrades or removes. Pure. A list is the sorted "name@version" strings a release ships (release.json `packages`).

export interface PackageChange {
  name: string;
  /** Versions in the running release (empty: newly added). */
  from: string[];
  /** Versions in the update (empty: removed). */
  to: string[];
}

const MAX_ENTRIES = 5000;
const ENTRY_RE = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*@[\w.+-]+$/i;

/** A valid package list, or null. One bad entry rejects the whole list: nothing is dropped silently. */
export function parsePackageList(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > MAX_ENTRIES) return null;
  return v.every((e) => typeof e === "string" && e.length <= 214 && ENTRY_RE.test(e))
    ? (v as string[])
    : null;
}

function group(list: readonly string[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const e of list) {
    const at = e.lastIndexOf("@");
    const name = e.slice(0, at);
    const version = e.slice(at + 1);
    const vs = m.get(name);
    if (!vs) m.set(name, [version]);
    else if (!vs.includes(version)) vs.push(version);
  }
  for (const vs of m.values()) vs.sort();
  return m;
}

/** Added, removed and re-versioned packages from `current` to `next`, by name; null when either list is unknown. */
export function diffPackages(
  current: readonly string[] | null | undefined,
  next: readonly string[] | null | undefined,
): PackageChange[] | null {
  if (!current || !next) return null;
  const a = group(current);
  const b = group(next);
  const out: PackageChange[] = [];
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    const from = a.get(name) ?? [];
    const to = b.get(name) ?? [];
    if (from.join(" ") !== to.join(" ")) out.push({ name, from, to });
  }
  return out.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
}

/** Counts for the summary line. */
export function summarizePackages(diff: readonly PackageChange[]): {
  added: number;
  updated: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  let updated = 0;
  for (const c of diff) {
    if (c.from.length === 0) added++;
    else if (c.to.length === 0) removed++;
    else updated++;
  }
  return { added, updated, removed };
}
