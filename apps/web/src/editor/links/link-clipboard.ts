// Copy and cut of a note-link chip that is selected as a whole (a click on it, or a selection of exactly its text):
// the clipboard gets the link's stored text `[[ID|text]]`, so it pastes anywhere as the same link. Works in every
// mode; the text of the note is changed only by a cut, as one edit. Nothing runs during an IME composition.
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { selectedLinkChip } from "./link-open-button";

export function linkChipClipboard(): Extension {
  const run = (cut: boolean) => (e: ClipboardEvent, view: EditorView) => {
    if (view.composing || !e.clipboardData) return false;
    const chip = selectedLinkChip(view.state);
    if (!chip) return false;
    if (cut && view.state.readOnly) return false;
    e.clipboardData.setData("text/plain", view.state.sliceDoc(chip.from, chip.to));
    e.preventDefault();
    if (cut)
      view.dispatch({
        changes: { from: chip.from, to: chip.to, insert: "" },
        selection: { anchor: chip.from },
        userEvent: "delete.cut",
        scrollIntoView: true,
      });
    return true;
  };
  return EditorView.domEventHandlers({ copy: run(false), cut: run(true) });
}
