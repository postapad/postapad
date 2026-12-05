// Pure model of the group list shown in the sidebar: live groups with their note counts, and the groups
// that were deleted together (same path and the same `trashedAt`) so they can be restored as one.
import { groupLeaf, isInGroup, type GroupPath } from "@postapad/core";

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
