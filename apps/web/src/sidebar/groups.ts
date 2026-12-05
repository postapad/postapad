// Pure model of the group list shown in the sidebar: live groups with their note counts, and the groups
// that were deleted together (same path and the same `trashedAt`) so they can be restored as one.
import { groupJoin, groupLeaf, groupParent, isInGroup, type GroupPath } from "@postapad/core";

export interface GroupRow {
  path: GroupPath;
  /** Last segment, shown as the label. */
  name: string;
  /** Nesting level, 0 for a top-level group. */
  depth: number;
  /** Notes outside the trash in this group and every group below it. */
  count: number;
}

export interface TrashedGroup {
  path: GroupPath;
  trashedAt: number;
  /** Trashed notes in this group and below it that were trashed in the same call. */
  count: number;
}

const segments = (path: GroupPath): string[] => path.split("/");

/** Tree order: a group is followed by its subgroups, siblings by UTF-16 order of their names. */
function compareTree(a: GroupPath, b: GroupPath): number {
  const x = segments(a);
  const y = segments(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
  }
  return x.length - y.length;
}

export function groupRows(
  groups: readonly GroupPath[],
  notes: readonly { group: GroupPath }[],
): GroupRow[] {
  return groups
    .filter((p) => p !== "")
    .sort(compareTree)
    .map((path) => ({
      path,
      name: groupLeaf(path),
      depth: segments(path).length - 1,
      count: notes.filter((n) => isInGroup(n.group, path)).length,
    }));
}

/**
 * Groups to offer for restoring: notes trashed together (one `trashedAt`) in a folder. Only the top-most
 * folder of each batch is listed, and a batch of a single note is left out (restoring that note brings its
 * folder back by itself).
 */
export function trashedGroups(
  trash: readonly { group: GroupPath; trashedAt: number | null }[],
): TrashedGroup[] {
  const batches = new Map<number, GroupPath[]>();
  for (const n of trash) {
    if (n.trashedAt === null || n.group === "") continue;
    const list = batches.get(n.trashedAt) ?? [];
    list.push(n.group);
    batches.set(n.trashedAt, list);
  }
  const rows: TrashedGroup[] = [];
  for (const [trashedAt, paths] of batches) {
    const tops = [...new Set(paths)].filter(
      (p) => !paths.some((q) => q !== p && isInGroup(p, q) && !isInGroup(q, p)),
    );
    for (const path of tops) {
      const count = paths.filter((p) => isInGroup(p, path)).length;
      if (count >= 2) rows.push({ path, trashedAt, count });
    }
  }
  return rows.sort((a, b) => b.trashedAt - a.trashedAt || compareTree(a.path, b.path));
}

// ---- tree ----

/** The `localStorage` key that remembers which groups are expanded (a JSON array of group paths). */
export const EXPANDED_KEY = "postapad:group-expanded";

export interface TreeRow extends GroupRow {
  /** The group has subgroups. */
  hasChildren: boolean;
  expanded: boolean;
  /** Position among its siblings (1-based) and the number of siblings, for the tree's ARIA attributes. */
  posinset: number;
  setsize: number;
}

/** Rows in view: a group is listed when every group above it is expanded. */
export function treeRows(rows: readonly GroupRow[], expanded: ReadonlySet<string>): TreeRow[] {
  const known = new Set(rows.map((r) => r.path));
  const children = new Map<string, string[]>();
  for (const r of rows) {
    const parent = groupParent(r.path);
    const list = children.get(parent) ?? [];
    list.push(r.path);
    children.set(parent, list);
  }
  const out: TreeRow[] = [];
  const open = new Set<string>();
  for (const r of rows) {
    const parent = groupParent(r.path);
    // `rows` is in tree order, so a parent is decided before its children.
    if (parent !== "" && known.has(parent) && !open.has(parent)) continue;
    const hasChildren = (children.get(r.path)?.length ?? 0) > 0;
    const isOpen = hasChildren && expanded.has(r.path);
    if (isOpen) open.add(r.path);
    const siblings = children.get(parent) ?? [];
    out.push({
      ...r,
      hasChildren,
      expanded: isOpen,
      posinset: siblings.indexOf(r.path) + 1,
      setsize: siblings.length,
    });
  }
  return out;
}

export type TreeAction =
  { type: "focus"; index: number } | { type: "expand" } | { type: "collapse" } | { type: "toggle" };

/** What a navigation key does in the tree (ARIA tree pattern), or `null` for any other key. */
export function treeKey(
  key: string,
  rows: readonly TreeRow[],
  index: number,
  rtl = false,
): TreeAction | null {
  const row = rows[index];
  if (!row) return null;
  const forward = rtl ? "ArrowLeft" : "ArrowRight";
  const back = rtl ? "ArrowRight" : "ArrowLeft";
  switch (key) {
    case "ArrowDown":
      return { type: "focus", index: Math.min(rows.length - 1, index + 1) };
    case "ArrowUp":
      return { type: "focus", index: Math.max(0, index - 1) };
    case "Home":
      return { type: "focus", index: 0 };
    case "End":
      return { type: "focus", index: rows.length - 1 };
    case "Enter":
    case " ":
      return row.hasChildren ? { type: "toggle" } : null;
    case forward:
      if (!row.hasChildren) return null;
      return row.expanded ? { type: "focus", index: index + 1 } : { type: "expand" };
    case back: {
      if (row.hasChildren && row.expanded) return { type: "collapse" };
      const parent = groupParent(row.path);
      const at = rows.findIndex((r) => r.path === parent);
      return at >= 0 ? { type: "focus", index: at } : null;
    }
    default:
      return null;
  }
}

/**
 * Typeahead: the next row (after `from`, wrapping) whose name starts with `query`, ignoring case. A query of
 * one repeated character cycles through the rows that start with it.
 */
export function typeaheadIndex(
  rows: readonly { name: string }[],
  from: number,
  query: string,
): number {
  if (rows.length === 0 || query === "") return -1;
  const q = query.toLocaleLowerCase();
  const repeated = [...q].every((c) => c === q[0]);
  const needle = repeated ? q[0]! : q;
  const start = repeated ? from + 1 : from;
  for (let i = 0; i < rows.length; i++) {
    const at = (((start + i) % rows.length) + rows.length) % rows.length;
    if (rows[at]!.name.toLocaleLowerCase().startsWith(needle)) return at;
  }
  return -1;
}

export interface GroupChoice {
  path: GroupPath;
  /** Shown text: the full path, or null for the top level (the caller supplies its translated name). */
  label: string | null;
  depth: number;
}

/**
 * Where a note or a group can be put: the top level and every group, except (when moving a group) that group
 * and everything inside it.
 */
export function groupChoices(groups: readonly GroupPath[], moving?: GroupPath): GroupChoice[] {
  const list: GroupChoice[] = [{ path: "", label: null, depth: 0 }];
  for (const r of groupRows(groups, [])) {
    if (moving !== undefined && isInGroup(r.path, moving)) continue;
    list.push({ path: r.path, label: r.path, depth: r.depth });
  }
  return list;
}

/** The new path of group `from` when it becomes a child of `parent` (`""` = top level). */
export const movedPath = (from: GroupPath, parent: GroupPath): GroupPath =>
  groupJoin(parent, groupLeaf(from));

/** Dropping group `from` into `parent` changes something and does not put a group inside itself. */
export const canMoveGroup = (from: GroupPath, parent: GroupPath): boolean =>
  groupParent(from) !== parent && !isInGroup(parent, from);

/** Reads the remembered expanded groups; anything unreadable gives an empty set. */
export function parseExpanded(raw: string | null): Set<string> {
  if (!raw) return new Set();
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v)
      ? new Set(v.filter((x): x is string => typeof x === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

export const serializeExpanded = (set: ReadonlySet<string>): string =>
  JSON.stringify([...set].sort());

/** Keeps only groups that still exist, so deleted groups do not pile up in storage. */
export const pruneExpanded = (
  set: ReadonlySet<string>,
  groups: readonly GroupPath[],
): Set<string> => {
  const live = new Set(groups);
  return new Set([...set].filter((p) => live.has(p)));
};

/** After a group moved from `from` to `to`, its expanded state follows it (with everything below it). */
export function renameExpanded(
  set: ReadonlySet<string>,
  from: GroupPath,
  to: GroupPath,
): Set<string> {
  const out = new Set<string>();
  for (const p of set) {
    if (p === from) out.add(to);
    else if (p.startsWith(from + "/")) out.add(to + p.slice(from.length));
    else out.add(p);
  }
  return out;
}
