// The labels the dashboard shows and filters by: the note's bracket names that are DEFINED labels. Other
// bracketed text in a note never appears here (FORMAT.md 6.2).
import { foldSearch } from "@postapad/core";
import { definedLabelsOf } from "../../labels/defined";
import { getLabelDefs } from "../../labels/store";
import type { NoteEntry } from "../../notes/model";

/** Defined label names of `e` as written in the definitions (`null` = not indexed yet). */
export function dashboardLabels(e: NoteEntry): string[] | null {
  // Global labels only: a note's local labels are not shown on the dashboard until made global.
  return definedLabelsOf(
    e,
    getLabelDefs().map((d) => d.name),
  );
}

/** The same, folded: the form `DashboardFilter.labels` uses. */
export function dashboardLabelsFolded(e: NoteEntry): string[] | null {
  return dashboardLabels(e)?.map(foldSearch) ?? null;
}
