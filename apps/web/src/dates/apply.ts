// Writing a picked date: to a line of the open note (one undo step in the editor) or to the note's frontmatter.
import { labelNamesInText } from "../labels/local";
import { formatDateTime, parseNote } from "@postapad/core";
import { getActiveEditor } from "../editor/commands";
import { saveNow } from "../editor/save-now";
import { labelNames } from "../labels/defs";
import { getLabelDefs } from "../labels/store";
import { patchMetadata, selectedId } from "../notes/store";
import { lineDatesAt, planLineDate } from "./line-edit";
import type { PickerTarget } from "./picker-store";

/** The date or date-time to write for a picked day (`YYYY-MM-DD`) and optional time of day (`HH:MM`). */
export function pickedTime(day: string, clock: string): string | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!d) return null;
  if (clock === "") return day;
  const c = /^(\d{2}):(\d{2})$/.exec(clock);
  if (!c) return null;
  const at = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(c[1]), Number(c[2]), 0);
  if (at.getMonth() !== Number(d[2]) - 1) return null;
  return formatDateTime(at);
}

/** The time now written for `target` (null: none). */
export function currentTime(target: PickerTarget): string | null {
  const ed = target.scope === "line" ? target.editor : getActiveEditor();
  if (!ed) return null;
  if (target.scope === "line") return lineDatesAt(ed.getLineView(), target.pos)[target.kind];
  try {
    return parseNote(ed.getValue()).metadata.known[target.kind] ?? null;
  } catch {
    return null;
  }
}

export type ApplyResult = "ok" | "nothing" | "failed";

/** Set (`time`) or clear (`null`) the date of `target`. */
export async function applyDate(target: PickerTarget, time: string | null): Promise<ApplyResult> {
  if (target.scope === "note") {
    const id = selectedId();
    if (!id) return "failed";
    try {
      await saveNow(); // the typed text is stored first, so the frontmatter edit starts from it
      await patchMetadata(id, target.kind === "due" ? { due: time } : { start: time });
      return "ok";
    } catch {
      return "failed";
    }
  }
  const ed = target.editor;
  if (ed.isComposing()) await ed.commitComposition();
  const edit = planLineDate(
    ed.getLineView(),
    target.pos,
    target.kind,
    time,
    labelNamesInText(ed.getLineView(), labelNames(getLabelDefs())),
  );
  if (!edit) return "nothing";
  ed.applyEdit(edit);
  return "ok";
}
