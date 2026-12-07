// Types of the notes dashboard query (pure data in, pure data out).
// Pure TypeScript: no DOM, Node or Electron APIs.

/** The fields the dashboard reads. Web `NoteEntry` satisfies it structurally (no mapping, no copies). */
export interface DashboardNote {
  readonly id: string;
  readonly rev: string;
  /** NFC + case-folded title (sort key). */
  readonly titleKey: string;
  /** Epoch ms. */
  readonly created: number;
  /** Epoch ms. */
  readonly modified: number;
  readonly trashedAt: number | null;
  readonly archived: boolean;
  readonly pinned: boolean;
  /** GroupPath, "" = root. */
  readonly group: string;
}

export const DASHBOARD_TABS = ["all", "recent", "archived", "pinned"] as const;
export type DashboardTab = (typeof DASHBOARD_TABS)[number];
export const DASHBOARD_SORT_KEYS = ["modified", "created", "title", "edits"] as const;
export type DashboardSortKey = (typeof DASHBOARD_SORT_KEYS)[number];

export interface DashboardSort {
  readonly key: DashboardSortKey;
  readonly dir: "asc" | "desc";
}

export interface DashboardFilter {
  readonly tab: DashboardTab;
  /** Folded names; [] = no label filter; a note matches when it has any of them. */
  readonly labels: readonly string[];
  /** null = no filter; a path includes its subgroups; "" = only notes without a group. */
  readonly group: string | null;
}

export interface DashboardQueryContext<T = DashboardNote> {
  readonly now: number;
  /** Edits in the window per note id; required when sort.key === "edits". */
  readonly edits?: ReadonlyMap<string, number>;
  /**
   * The note's DEFINED label names, folded, as the label filter sees them (never raw bracket text); null = the
   * note is not indexed yet. Required only when the filter names labels. This is where a note's local labels
   * join the global ones.
   */
  readonly labelsOf?: (n: T) => readonly string[] | null;
}

export interface DashboardResult<T> {
  readonly rows: T[];
  /** Notes excluded only because their labels are not indexed yet (UI shows "Indexing…"). */
  readonly pendingLabels: number;
}

export interface DashboardCounts {
  readonly all: number;
  readonly recent: number;
  readonly archived: number;
  readonly pinned: number;
  readonly trash: number;
}

export const RECENT_DAYS = 7;
/** Days of edit history shown (default revision retention keeps every revision for 7 days). */
export const EDIT_DAYS = 7;
