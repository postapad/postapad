// Label commands against an editor. Keyboard / IME path: both commit an active composition FIRST (so the text
// being composed is part of the document before the label goes in) and then apply ONE undo step.
import type { EditorAdapter } from "../editor/adapter";
import { getSettings } from "../settings";
import { labelInsertEdit, labelToggleEdit } from "./edit";
import { labelNames, slotLabel } from "./defs";

/** Insert the label of hotkey slot 1..9 at the caret. A slot without a definition does nothing. */
export async function runLabelInsert(ed: EditorAdapter, slot: number): Promise<void> {
  if (ed.isComposing()) await ed.commitComposition();
  const def = slotLabel(getSettings().labels, slot);
  if (!def) {
    ed.focus();
    return;
  }
  ed.applyEdit(labelInsertEdit(ed.getLineView(), ed.getSelection(), def.name));
}

/** Resolve (wrap in `~~`) or unresolve the label at the caret. */
export async function runLabelToggle(ed: EditorAdapter): Promise<void> {
  if (ed.isComposing()) await ed.commitComposition();
  const edit = labelToggleEdit(
    ed.getLineView(),
    ed.getSelection(),
    labelNames(getSettings().labels),
  );
  if (edit) ed.applyEdit(edit);
  else ed.focus();
}
