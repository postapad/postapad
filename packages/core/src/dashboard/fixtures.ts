import type { DashboardNote } from "./types";

export const NOW = Date.UTC(2026, 11, 9, 12, 0, 0); // Wed 2026-12-09
export const DAY = 86_400_000;

export function note(id: string, over: Partial<DashboardNote> = {}): DashboardNote {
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
