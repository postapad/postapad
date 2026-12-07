// The dashboard's rows and counts: one filter pass, one numeric sort.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { isInGroup } from "../storage/groups";
import type {
  DashboardCounts,
  DashboardFilter,
  DashboardNote,
  DashboardQueryContext,
  DashboardResult,
  DashboardSort,
} from "./types";
import { RECENT_DAYS } from "./types";

const DAY_MS = 86_400_000;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Live notes of a tab, newest sort etc. are applied by the caller; trashed notes never match. */
function inTab(n: DashboardNote, tab: DashboardFilter["tab"], recentCutoff: number): boolean {
  if (n.trashedAt !== null) return false;
  switch (tab) {
    case "all":
      return !n.archived;
    case "recent":
      return !n.archived && n.created >= recentCutoff;
    case "archived":
      return n.archived;
    case "pinned":
      return n.pinned && !n.archived;
  }
}

/**
 * The notes of a tab that pass the label and group filters, sorted. Returns the caller's objects in a new array.
 * Sorting by `edits` needs `ctx.edits` with every row's id; otherwise a RangeError is thrown.
 */
export function dashboardRows<T extends DashboardNote>(
  notes: Iterable<T>,
  filter: DashboardFilter,
  sort: DashboardSort,
  ctx: DashboardQueryContext<T>,
): DashboardResult<T> {
  const cutoff = ctx.now - RECENT_DAYS * DAY_MS;
  const wanted = filter.labels.length > 0 ? new Set(filter.labels) : null;
  const { group } = filter;
  const rows: T[] = [];
  let pendingLabels = 0;
  for (const n of notes) {
    if (!inTab(n, filter.tab, cutoff)) continue;
    if (group !== null && (group === "" ? n.group !== "" : !isInGroup(n.group, group))) continue;
    if (wanted) {
      const labels = ctx.labelsOf?.(n) ?? null;
      if (labels === null) {
        pendingLabels++;
        continue;
      }
      let hit = false;
      for (const l of labels) {
        if (wanted.has(l)) {
          hit = true;
          break;
        }
      }
      if (!hit) continue;
    }
    rows.push(n);
  }
  const sign = sort.dir === "asc" ? 1 : -1;
  let primary: (a: T, b: T) => number;
  switch (sort.key) {
    case "modified":
      primary = (a, b) => a.modified - b.modified;
      break;
    case "created":
      primary = (a, b) => a.created - b.created;
      break;
    case "title":
      primary = (a, b) => collator.compare(a.titleKey, b.titleKey);
      break;
    case "edits": {
      const edits = ctx.edits;
      if (!edits) throw new RangeError("Sorting by edits needs the edit counts.");
      for (const r of rows) {
        if (!edits.has(r.id)) throw new RangeError(`No edit count for note ${r.id}.`);
      }
      primary = (a, b) => edits.get(a.id)! - edits.get(b.id)!;
      break;
    }
  }
  rows.sort((a, b) => {
    const c = primary(a, b);
    if (c !== 0) return sign * c;
    if (a.modified !== b.modified) return b.modified - a.modified;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return { rows, pendingLabels };
}

/** How many notes each tab holds (and the trash), before label and group filters. */
export function dashboardCounts(notes: Iterable<DashboardNote>, now: number): DashboardCounts {
  const cutoff = now - RECENT_DAYS * DAY_MS;
  let all = 0;
  let recent = 0;
  let archived = 0;
  let pinned = 0;
  let trash = 0;
  for (const n of notes) {
    if (n.trashedAt !== null) trash++;
    else if (n.archived) archived++;
    else {
      all++;
      if (n.created >= cutoff) recent++;
      if (n.pinned) pinned++;
    }
  }
  return { all, recent, archived, pinned, trash };
}

/** Live (not trashed, not archived) notes per top-level group, subgroups included; "" = root notes. */
export function groupCounts(notes: Iterable<DashboardNote>): Map<string, number> {
  const out = new Map<string, number>();
  for (const n of notes) {
    if (n.trashedAt !== null || n.archived) continue;
    const i = n.group.indexOf("/");
    const top = i < 0 ? n.group : n.group.slice(0, i);
    out.set(top, (out.get(top) ?? 0) + 1);
  }
  return out;
}
