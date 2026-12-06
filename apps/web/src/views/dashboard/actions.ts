// What the toolbar buttons do: export the selected (or shown) notes, and create a note in the filtered group/label.
import { addNoteLabel, foldSearch, type DashboardFilter } from "@postapad/core";
import { t } from "../../i18n";
import { exportNotes } from "../../io/actions";
import { setIoState } from "../../io/state";
import { getLabelDefs } from "../../labels/store";
import type { NoteEntry } from "../../notes/model";
import { canWrite, createNote, getText, saveText, setView } from "../../notes/store";
import { openFromDashboard } from "./Row";
import { getSelectedIds } from "./selection";

/** The ids an export acts on: the selection when there is one, else every row shown. */
export function exportIds(rows: readonly NoteEntry[]): readonly string[] {
  const sel = getSelectedIds();
  return sel.length > 0 ? sel : rows.map((r) => r.id);
}

export async function exportShown(rows: readonly NoteEntry[]): Promise<void> {
  const ids = exportIds(rows);
  if (ids.length === 0) return;
  try {
    await exportNotes(ids);
  } catch (err) {
    console.warn("export failed", err);
    setIoState({ error: t("io.error.export", "Export failed.") });
  }
}

/** The one label to put on a new note: only when exactly one label is filtered. */
export function newNoteLabel(filter: DashboardFilter): string | null {
  if (filter.labels.length !== 1) return null;
  const folded = filter.labels[0]!;
  return getLabelDefs().find((d) => foldSearch(d.name) === folded)?.name ?? null;
}

/** New note in the filtered group (when one is chosen) with the single filtered label; it opens. */
export async function newNoteFromFilter(filter: DashboardFilter): Promise<void> {
  if (!canWrite()) return;
  const group = filter.group ?? "";
  const id = await createNote("", { group, open: false });
  const label = newNoteLabel(filter);
  if (label !== null) {
    try {
      const { text, rev } = await getText(id);
      const next = addNoteLabel(
        text,
        label,
        getLabelDefs().map((d) => d.name),
      );
      if (next !== null) await saveText(id, next, rev);
    } catch (err) {
      console.warn("could not add the label to the new note", err);
    }
  }
  setView("notes");
  openFromDashboard(id);
}
