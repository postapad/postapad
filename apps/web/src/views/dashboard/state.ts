// Session state of the dashboard: tab, sort, filters and the row cursor. Nothing here is persisted; closing the
// view keeps it for the next open (until reload). Rows are derived from the notes store, never copied.
import { useEffect, useState } from "preact/hooks";
import {
  dashboardCounts,
  dashboardRows,
  type DashboardCounts,
  type DashboardFilter,
  type DashboardSort,
  type DashboardSortKey,
  type DashboardTab,
} from "@postapad/core";
import { subscribeLabels } from "../../labels/store";
import { allEntries, getNotesState, subscribeNotes } from "../../notes/store";
import type { NoteEntry } from "../../notes/model";
import { countAllEdits, editsVisible } from "./edits";
import { dashboardLabelsFolded } from "./labels";

export interface DashState {
  tab: DashboardTab;
  sort: DashboardSort;
  filter: DashboardFilter;
  cursor: number;
}

const DEFAULT_DIR: Record<DashboardSortKey, "asc" | "desc"> = {
  modified: "desc",
  created: "desc",
  title: "asc",
  edits: "desc",
};

let state: DashState = {
  tab: "all",
  sort: { key: "modified", dir: "desc" },
  filter: { tab: "all", labels: [], group: null },
  cursor: 0,
};
let version = 0;
/** Edits per note, filled when the user sorts by edits (complete before the sort applies). */
let editsMap: ReadonlyMap<string, number> | null = null;
let counting: { done: number; total: number } | null = null;
let countRun = 0;
const listeners = new Set<() => void>();

// A label added, renamed or removed changes which bracket names count, so rows are derived again.
subscribeLabels(() => {
  version++;
  listeners.forEach((fn) => fn());
});

export const getDashState = (): DashState => state;
export function subscribeDash(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function set(patch: Partial<DashState>): void {
  state = { ...state, ...patch };
  version++;
  listeners.forEach((fn) => fn());
}

export const setCursor = (i: number): void => {
  if (i !== state.cursor) set({ cursor: i });
};
export const getCounting = () => counting;

export function setTab(tab: DashboardTab): void {
  if (tab === state.tab) return;
  set({ tab, filter: { ...state.filter, tab }, cursor: 0 });
}
export function setLabels(labels: readonly string[]): void {
  set({ filter: { ...state.filter, labels }, cursor: 0 });
}
export function setGroup(group: string | null): void {
  if (group === state.filter.group) return;
  set({ filter: { ...state.filter, group }, cursor: 0 });
}

/** Sorts by `key`; the active key flips direction when `flip`. "edits" counts every candidate note first. */
export async function setSortKey(key: DashboardSortKey, flip = false): Promise<void> {
  const same = key === state.sort.key;
  const dir =
    same && flip
      ? state.sort.dir === "asc"
        ? "desc"
        : "asc"
      : same
        ? state.sort.dir
        : DEFAULT_DIR[key];
  if (key !== "edits") {
    countRun++; // a running count no longer applies
    counting = null;
    set({ sort: { key, dir }, cursor: 0 });
    return;
  }
  if (!editsVisible()) return;
  if (same) {
    set({ sort: { key, dir }, cursor: 0 });
    return;
  }
  const run = ++countRun;
  const ids = allEntries()
    .filter((e) => e.trashedAt === null)
    .map((e) => e.id);
  counting = { done: 0, total: ids.length };
  set({});
  const map = await countAllEdits(ids, (done, total) => {
    if (run !== countRun) return;
    counting = { done, total };
    set({});
  });
  if (run !== countRun) return;
  editsMap = map;
  counting = null;
  set({ sort: { key, dir }, cursor: 0 });
}

interface Derived {
  rows: readonly NoteEntry[];
  pendingLabels: number;
  counts: DashboardCounts;
}
let derived: { key: string; value: Derived } | null = null;

function derive(): Derived {
  const key = `${getNotesState().revision}:${version}`;
  if (derived?.key === key) return derived.value;
  const now = Date.now();
  const notes = allEntries();
  let edits: Map<string, number> | undefined;
  if (state.sort.key === "edits") {
    edits = new Map();
    for (const e of notes) edits.set(e.id, editsMap?.get(e.id) ?? 0); // new notes since the count: 0 edits
  }
  const res = dashboardRows(notes, state.filter, state.sort, {
    now,
    labelsOf: dashboardLabelsFolded,
    ...(edits ? { edits } : {}),
  });
  const value = {
    rows: res.rows,
    pendingLabels: res.pendingLabels,
    counts: dashboardCounts(notes, now),
  };
  derived = { key, value };
  return value;
}

/** The rows to show now (filtered, sorted) plus tab counts; re-renders on any notes or dashboard change. */
export function useDashboardRows(): Derived {
  const [, setN] = useState(0);
  useEffect(() => {
    const bump = () => setN((n) => n + 1);
    const offs = [subscribeNotes(bump), subscribeDash(bump)];
    return () => offs.forEach((off) => off());
  }, []);
  return derive();
}

/** Test hook. */
export function resetDashForTests(): void {
  countRun++;
  counting = null;
  editsMap = null;
  derived = null;
  state = {
    tab: "all",
    sort: { key: "modified", dir: "desc" },
    filter: { tab: "all", labels: [], group: null },
    cursor: 0,
  };
  version++;
}
