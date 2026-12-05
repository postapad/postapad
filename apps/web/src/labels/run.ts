// Label commands against an editor. Keyboard / IME path: both commit an active composition FIRST (so the text
// being composed is part of the document before the label goes in) and then apply ONE undo step.
import type { EditorAdapter } from "../editor/adapter";
import { applyFormat } from "../editor/formatting";
import { labelAtCaret, labelInsertEdit, labelToggleEdit } from "./edit";
import { labelNames, slotLabel } from "./defs";
import { stampNow } from "./stamp";
import { getLabelDefs } from "./store";

/** Insert the label of hotkey slot 1..9 at the caret. A slot without a definition does nothing. */
export async function runLabelInsert(ed: EditorAdapter, slot: number): Promise<void> {
  if (ed.isCodeMode()) {
    ed.focus();
    return;
  } // a code note has no labels (FORMAT.md section 6)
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
 * flips that item's checkbox instead. A label at the caret that cannot be toggled safely (for example inside a
 * larger strikethrough) leaves the note unchanged: the checkbox is not flipped in its place. One undo step.
 */
export async function runLabelToggle(ed: EditorAdapter): Promise<void> {
  if (ed.isCodeMode()) {
    ed.focus();
    return;
  } // no labels or checkboxes in a code note
  if (ed.isComposing()) await ed.commitComposition();
  const view = ed.getLineView();
  const sel = ed.getSelection();
  const names = labelNames(getLabelDefs());
  const at = stampNow();
  const edit =
    labelToggleEdit(view, sel, names, at) ??
    (labelAtCaret(view, sel, names)
      ? null
      : applyFormat(view, sel, "check", { at, labelNames: names }));
  if (edit) ed.applyEdit(edit);
  else ed.focus();
}
