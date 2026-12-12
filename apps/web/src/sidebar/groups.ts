// Pure model of the group list shown in the sidebar: live groups with their note counts, and the groups
// that were deleted together (same path and the same `trashedAt`) so they can be restored as one.
import {
  groupJoin,
  groupLeaf,
  groupParent,
  isInGroup,
  type GroupNoteSort,
  type GroupPath,
} from "@postapad/core";
import { names } from "../profiles/active";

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
export const EXPANDED_KEY = names().groupExpanded;

/** A note listed under its group in the tree. */
export interface TreeNote {
  id: string;
  title: string;
  /** Epoch ms; absent in an older snapshot (the time sorts then keep the title order). */
  created?: number;
  modified?: number;
  /** The note is its group's overview page. */
  overview?: boolean;
}

/** What orders and folds the tree: set by the user in the settings (the note files are untouched). */
export interface TreePrefs {
  sort: GroupNoteSort;
  /** Pinned groups: path -> priority (a higher number sits higher). */
  pins: Readonly<Record<string, number>>;
  /** Upper-case ids of the notes folded away in their group. */
  low: ReadonlySet<string>;
  /** The user's own order per group (upper-case ids), used by the `manual` sort. */
  order: Readonly<Record<string, string[]>>;
  /** List a group's overview page before its other notes. */
  overviewFirst?: boolean;
}

export const NO_PREFS: TreePrefs = { sort: "title-asc", pins: {}, low: new Set(), order: {} };

const byTitle = (a: TreeNote, b: TreeNote): number =>
  a.title.localeCompare(b.title) || (a.id < b.id ? -1 : 1);

/** The notes of one group in the order `sort` asks for (a new array). Manual: listed ids first, the rest by title. */
function sortGroupNotesBase(
  notes: readonly TreeNote[],
  sort: GroupNoteSort,
  manual: readonly string[] = [],
): TreeNote[] {
  const list = [...notes];
  const time = (n: TreeNote, key: "created" | "modified"): number => n[key] ?? 0;
  switch (sort) {
    case "manual": {
      const at = new Map(manual.map((id, i) => [id, i]));
      return list.sort((a, b) => {
        const x = at.get(a.id.toUpperCase());
        const y = at.get(b.id.toUpperCase());
        if (x !== undefined && y !== undefined) return x - y;
        if (x !== undefined) return -1;
        if (y !== undefined) return 1;
        return byTitle(a, b);
      });
    }
    case "title-desc":
      return list.sort((a, b) => byTitle(b, a));
    case "modified-desc":
      return list.sort((a, b) => time(b, "modified") - time(a, "modified") || byTitle(a, b));
    case "modified-asc":
      return list.sort((a, b) => time(a, "modified") - time(b, "modified") || byTitle(a, b));
    case "created-desc":
      return list.sort((a, b) => time(b, "created") - time(a, "created") || byTitle(a, b));
    case "created-asc":
      return list.sort((a, b) => time(a, "created") - time(b, "created") || byTitle(a, b));
    default:
      return list.sort(byTitle);
  }
}

/** The notes of one group in the order `sort` asks for; with `overviewFirst` the group's overview page leads. */
export function sortGroupNotes(
  notes: readonly TreeNote[],
  sort: GroupNoteSort,
  manual: readonly string[] = [],
  overviewFirst = false,
): TreeNote[] {
  const list = sortGroupNotesBase(notes, sort, manual);
  if (!overviewFirst) return list;
  return [...list.filter((n) => n.overview === true), ...list.filter((n) => n.overview !== true)];
}

/** Siblings with the pinned groups first (a higher priority first), the rest in their given order. */
export function orderByPin(
  paths: readonly string[],
  pins: Readonly<Record<string, number>>,
): string[] {
  const pin = (p: string): number => pins[p] ?? 0;
  return paths
    .map((p, i) => ({ p, i }))
    .sort((a, b) => pin(b.p) - pin(a.p) || a.i - b.i)
    .map((x) => x.p);
}

/** Key of the "N more" row of a group (never equal to a group path or a note id). */
export const moreKey = (group: GroupPath): string => `\u001fmore\u001f${group}`;

/** Row key of a note in the tree (never equal to a group path). */
export const noteKey = (id: string): string => `${id}`;

export interface TreeRow extends GroupRow {
  /** "group" for a group, "note" for a note listed under its group, "more" for the row that folds low-attention notes. */
  kind: "group" | "note" | "more";
  /** Group rows: the pin priority, when pinned. */
  pin?: number;
  /** Note rows: the note is folded away in its group ("low attention") and shown because the group's "more" row is open. */
  low?: boolean;
  /** "more" rows: how many notes are folded; `path` is `moreKey(group)`. */
  folded?: number;
  /** Set on note rows. */
  id?: string;
  /** Flat list: the group the note sits in, shown on its row (`""`: no group). */
  groupName?: string;
  /** The group this row sits in (`""` for a top-level group). */
  parent: GroupPath;
  /** The group has subgroups or notes of its own, so it can be opened. */
  hasChildren: boolean;
  expanded: boolean;
  /** Position among its siblings (1-based) and the number of siblings, for the tree's ARIA attributes. */
  posinset: number;
  setsize: number;
}

/**
 * Rows in view: a group is listed when every group above it is expanded. An open group lists its subgroups
 * (pinned ones first), then the notes that sit directly in it (`notes`, keyed by group path) in the order of
 * `prefs`. Low-attention notes are folded behind one "more" row until `lowOpen` has the group.
 */
export function treeRows(
  rows: readonly GroupRow[],
  expanded: ReadonlySet<string>,
  notes: ReadonlyMap<GroupPath, readonly TreeNote[]> = new Map(),
  prefs: TreePrefs = NO_PREFS,
  lowOpen: ReadonlySet<string> = new Set(),
): TreeRow[] {
  const known = new Set(rows.map((r) => r.path));
  const byPath = new Map(rows.map((r) => [r.path, r]));
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const r of rows) {
    const parent = groupParent(r.path);
    if (parent === "" || !known.has(parent)) roots.push(r.path);
    else children.set(parent, [...(children.get(parent) ?? []), r.path]);
  }
  const out: TreeRow[] = [];
  const emit = (path: string, parent: GroupPath, posinset: number, setsize: number) => {
    const r = byPath.get(path)!;
    const subs = orderByPin(children.get(path) ?? [], prefs.pins);
    const own = sortGroupNotes(
      notes.get(path) ?? [],
      prefs.sort,
      prefs.order[path],
      prefs.overviewFirst === true,
    );
    const hasChildren = subs.length + own.length > 0;
    const isOpen = hasChildren && expanded.has(path);
    const pin = prefs.pins[path];
    out.push({
      ...r,
      kind: "group",
      parent,
      hasChildren,
      expanded: isOpen,
      posinset,
      setsize,
      ...(pin !== undefined ? { pin } : {}),
    });
    if (!isOpen) return;
    const normal = own.filter((n) => !prefs.low.has(n.id.toUpperCase()));
    const folded = own.filter((n) => prefs.low.has(n.id.toUpperCase()));
    const open = lowOpen.has(path);
    const total =
      subs.length + normal.length + (folded.length > 0 ? 1 + (open ? folded.length : 0) : 0);
    let at = 0;
    subs.forEach((c) => emit(c, path, ++at, total));
    const noteRow = (n: TreeNote, low: boolean): TreeRow => ({
      kind: "note",
      id: n.id,
      path: noteKey(n.id),
      name: n.title,
      depth: r.depth + 1,
      count: 0,
      parent: path,
      hasChildren: false,
      expanded: false,
      posinset: ++at,
      setsize: total,
      ...(low ? { low: true } : {}),
    });
    for (const n of normal) out.push(noteRow(n, false));
    if (folded.length > 0) {
      out.push({
        kind: "more",
        path: moreKey(path),
        name: path,
        depth: r.depth + 1,
        count: 0,
        parent: path,
        hasChildren: true,
        expanded: open,
        posinset: ++at,
        setsize: total,
        folded: folded.length,
      });
      if (open) for (const n of folded) out.push(noteRow(n, true));
    }
  };
  orderByPin(roots, prefs.pins).forEach((p, i) => emit(p, groupParent(p), i + 1, roots.length));
  return out;
}

/**
 * The flat list: every note (grouped ones too) in one list in the order of `prefs`, each row naming its group. A
 * "manual" order is per group, so across groups it falls back to the title.
 */
export function flatRows(
  notes: ReadonlyMap<GroupPath, readonly TreeNote[]>,
  prefs: TreePrefs = NO_PREFS,
): TreeRow[] {
  const all: { n: TreeNote; group: GroupPath }[] = [];
  const groupOf = new Map<string, GroupPath>();
  for (const [group, list] of notes)
    for (const n of list) {
      groupOf.set(n.id, group);
      all.push({ n, group });
    }
  const sorted = sortGroupNotes(
    all.map((x) => x.n),
    prefs.sort,
  );
  return sorted.map((n, i) => {
    const group = groupOf.get(n.id) ?? "";
    return {
      kind: "note",
      id: n.id,
      path: noteKey(n.id),
      name: n.title,
      depth: 0,
      count: 0,
      parent: group,
      groupName: group,
      hasChildren: false,
      expanded: false,
      posinset: i + 1,
      setsize: sorted.length,
      ...(prefs.low.has(n.id.toUpperCase()) ? { low: true } : {}),
    };
  });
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
      const parent = row.parent;
      const at = rows.findIndex((r) => r.kind === "group" && r.path === parent);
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
  const repeated = Array.from(q).every((c) => c === q[0]);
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
