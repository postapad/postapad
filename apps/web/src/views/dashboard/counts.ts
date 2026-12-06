// Sidebar count badges. Counts come from core and are recomputed once per notes-store revision.
import { h, type JSX } from "preact";
import { dashboardCounts, groupCounts, type DashboardCounts } from "@postapad/core";
import { allEntries, getNotesState, useNotesRevision } from "./notes-state";
import "./insights.css";

let memo: { rev: number; counts: DashboardCounts; groups: Map<string, number> } | null = null;

function compute(): NonNullable<typeof memo> {
  const rev = getNotesState().revision;
  if (memo?.rev === rev) return memo;
  const notes = allEntries();
  memo = { rev, counts: dashboardCounts(notes, Date.now()), groups: groupCounts(notes) };
  return memo;
}

/** The numbers behind the badges (also used by tests). */
export function navCount(
  p: { kind: "all" | "pinned" | "archive" | "trash" } | { group: string },
): number {
  const m = compute();
  if ("group" in p) return m.groups.get(p.group) ?? 0;
  switch (p.kind) {
    case "all":
      return m.counts.all;
    case "pinned":
      return m.counts.pinned;
    case "archive":
      return m.counts.archived;
    case "trash":
      return m.counts.trash;
  }
}

export function NavCount(
  p: { kind: "all" | "pinned" | "archive" | "trash" } | { group: string },
): JSX.Element | null {
  useNotesRevision();
  return h("span", { class: "dash-count", "data-testid": "dash-count" }, String(navCount(p)));
}
