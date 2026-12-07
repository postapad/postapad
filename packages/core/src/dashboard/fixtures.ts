import type { DashboardNote, DashboardQueryContext } from "./types";

export const NOW = Date.UTC(2026, 11, 9, 12, 0, 0); // Wed 2026-12-09
export const DAY = 86_400_000;

/** A test note with the folded defined labels the label filter reads (`null` = not indexed). */
export interface LabeledNote extends DashboardNote {
  readonly labels: readonly string[] | null;
}

/** The query context of `LabeledNote`s. */
export const ctxAt = (
  now: number,
  more: Partial<DashboardQueryContext<LabeledNote>> = {},
): DashboardQueryContext<LabeledNote> => ({ now, labelsOf: (n) => n.labels, ...more });

export function note(id: string, over: Partial<LabeledNote> = {}): LabeledNote {
  return {
    id,
    rev: "r",
    titleKey: id.toLowerCase(),
    created: NOW - 30 * DAY,
    modified: NOW - 30 * DAY,
    trashedAt: null,
    archived: false,
    pinned: false,
    group: "",
    labels: [],
    ...over,
  };
}
