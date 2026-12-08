// Label commands against an editor. Keyboard / IME path: both commit an active composition FIRST (so the text
// being composed is part of the document before the label goes in) and then apply ONE undo step.
import type { EditorAdapter } from "../editor/adapter";
import { applyFormat } from "../editor/formatting";
import { labelAtCaret, labelInsertEdit, labelToggleEdit } from "./edit";
import { addLabel, checkLabelName, labelNames, removeLabel, slotLabel } from "./defs";
import { bracketAtCaret, type LabelScope } from "./promote";
import { doneNow, stampNow } from "./stamp";
import { getLabelDefs, setLabelDefs } from "./store";
import { labelNamesInText } from "./local";
import { withLocalLabel, withoutLocalLabel, parseNote, isStorageError } from "@postapad/core";
import { patchMetadata, selectedEntry } from "../notes/store";
import { showToast } from "../shell/toast";
import { t } from "../i18n";

/** The label names that apply in the editor's note: the vault's plus the note's local labels. */
export const editorLabelNames = (ed: EditorAdapter): string[] =>
  labelNamesInText(ed.getLineView(), labelNames(getLabelDefs()));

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
  const names = editorLabelNames(ed);
  const at = stampNow();
  const edit =
    labelToggleEdit(view, sel, names, at) ??
    (labelAtCaret(view, sel, names)
      ? null
      : applyFormat(view, sel, "check", { at, labelNames: names, doneAt: doneNow() }));
  if (edit) ed.applyEdit(edit);
  else ed.focus();
}

/**
 * Makes `name` a label and returns whether it was saved. "global": a gray definition, last in the list (undo =
 * remove it in the Labels dialog). "note": added to the open note's `labels` key, so it is a label in that note
 * only (FORMAT.md 6.2); `noteId` defaults to the selected note.
 */
export async function makeLabel(
  name: string,
  scope: LabelScope = "global",
  noteId?: string,
): Promise<boolean> {
  const defs = getLabelDefs();
  if (checkLabelName(defs, name) !== "ok") return false;
  if (scope === "global") return setLabelDefs(addLabel(defs, name, "gray"));
  const id = noteId ?? selectedEntry()?.id;
  if (!id) return false;
  return changeLocalLabels(id, (labels) => withLocalLabel(labels, name));
}

/**
 * Changes a note's `labels` key, computed from the note's text after text typed just before is saved (so a
 * concurrent edit is kept). A `labels` value that is not a list of names is never overwritten or removed: the
 * note stays as it is and a toast says why. False when the note is gone or nothing was written for that reason.
 */
async function changeLocalLabels(
  noteId: string,
  change: (labels: readonly string[] | undefined) => string[],
): Promise<boolean> {
  const seen = { invalid: false };
  try {
    await patchMetadata(noteId, (text) => {
      const meta = parseNote(text).metadata;
      if (meta.invalidKeys.includes("labels")) {
        seen.invalid = true;
        return null;
      }
      return { labels: change(meta.known.labels) };
    });
  } catch (err) {
    if (isStorageError(err) && err.code === "not-found") return false;
    throw err;
  }
  if (seen.invalid)
    showToast(
      t(
        "label.local.invalid",
        "This note's labels list in its frontmatter can't be read, so it was left as it is. Fix it in the note first.",
      ),
    );
  return !seen.invalid;
}

/**
 * A note's local label made global: the definition is written first, then the name leaves the note's `labels`
 * key (a stop in between leaves it in both places, which means the same).
 */
export async function promoteLocalLabel(name: string, noteId: string): Promise<boolean> {
  const defs = getLabelDefs();
  const nfc = name.normalize("NFC");
  const defined = defs.some((d) => d.name.normalize("NFC") === nfc);
  if (!defined && !(await setLabelDefs(addLabel(defs, nfc, "gray")))) return false;
  return removeLocalLabel(name, noteId);
}

/** Removes `name` from a note's `labels` key (the text keeps `[name]`, which is plain text unless defined). */
export function removeLocalLabel(name: string, noteId: string): Promise<boolean> {
  return changeLocalLabels(noteId, (labels) => withoutLocalLabel(labels, name));
}

/**
 * A global label made a label of one note only: added to that note's `labels` key first, then its definition is
 * removed. Other notes keep their `[name]` text, which is plain text there from now on.
 */
export async function demoteLabel(name: string, noteId: string): Promise<boolean> {
  // The definition stays when the note's `labels` cannot take the name.
  if (!(await changeLocalLabels(noteId, (labels) => withLocalLabel(labels, name)))) return false;
  const defs = getLabelDefs();
  const nfc = name.normalize("NFC");
  const at = defs.findIndex((d) => d.name.normalize("NFC") === nfc);
  return at < 0 ? true : setLabelDefs(removeLabel(defs, at));
}

/** "Make label" for the undefined bracket text at the caret; false when there is none or it was not saved. */
export async function runMakeLabel(
  ed: EditorAdapter,
  scope: LabelScope = "global",
): Promise<boolean> {
  if (ed.isCodeMode()) return false;
  if (ed.isComposing()) await ed.commitComposition();
  const hit = bracketAtCaret(ed.getLineView(), ed.getSelection(), editorLabelNames(ed));
  if (!hit) return false;
  const ok = await makeLabel(hit.name, scope);
  ed.focus();
  return ok;
}
