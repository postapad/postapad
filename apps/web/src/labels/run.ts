// Label commands against an editor. Keyboard / IME path: both commit an active composition FIRST (so the text
// being composed is part of the document before the label goes in) and then apply ONE undo step.
import type { EditorAdapter } from "../editor/adapter";
import { applyFormat } from "../editor/formatting";
import { labelInsertEdit, labelToggleEdit } from "./edit";
import { labelNames, slotLabel } from "./defs";
import { getLabelDefs } from "./store";

/** Insert the label of hotkey slot 1..9 at the caret. A slot without a definition does nothing. */
export async function runLabelInsert(ed: EditorAdapter, slot: number): Promise<void> {
  if (ed.isCodeMode()) return ed.focus(); // a code note has no labels (FORMAT.md section 6)
  if (ed.isComposing()) await ed.commitComposition();
  const def = slotLabel(getLabelDefs(), slot);
  if (!def) {
    ed.focus();
    return;
  }
  ed.applyEdit(labelInsertEdit(ed.getLineView(), ed.getSelection(), def.name));
}

/**
 * Resolve (wrap in `~~`) or unresolve the label at the caret. With no label there, a caret on a checklist line
 * flips that item's checkbox instead. One undo step either way.
 */
export async function runLabelToggle(ed: EditorAdapter): Promise<void> {
  if (ed.isCodeMode()) return ed.focus(); // no labels or checkboxes in a code note
  if (ed.isComposing()) await ed.commitComposition();
  const view = ed.getLineView();
  const sel = ed.getSelection();
  const edit =
    labelToggleEdit(view, sel, labelNames(getLabelDefs())) ?? applyFormat(view, sel, "check");
  if (edit) ed.applyEdit(edit);
  else ed.focus();
}
