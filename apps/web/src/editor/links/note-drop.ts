// A note dragged from the sidebar and dropped on the editor becomes a link to it at the drop point (the same text the
// "Link to note" command writes). Files are left to the attachment drop; a note drag carries only the custom type.
import { t } from "../../i18n";
import { getEntry, selectedId } from "../../notes";
import { showToast } from "../../shell/toast";
import { NOTE_MIME, hasNoteDrag } from "../../sidebar/note-drag";
import type { EditorAdapter } from "../adapter";
import { dropLinkEdit } from "./link-edit";

/** Whether a note dropped now would be linked: a Markdown note that can be changed, and no composition running. */
const accepts = (ed: EditorAdapter): boolean =>
  !ed.isCodeMode() && !ed.isReadOnly() && !ed.isComposing();

/** Makes the editor host take a dropped sidebar note as a link. Returns the cleanup function. */
export function installNoteDrop(
  host: HTMLElement,
  getEditor: () => EditorAdapter | null,
): () => void {
  const over = (e: DragEvent) => {
    if (!hasNoteDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const ed = getEditor();
    const ok = ed !== null && accepts(ed);
    if (e.dataTransfer) e.dataTransfer.dropEffect = ok ? "link" : "none";
    if (ok) host.dataset.dropActive = "true";
    else delete host.dataset.dropActive;
  };
  const leave = (e: DragEvent) => {
    if (!host.contains(e.relatedTarget as Node | null)) delete host.dataset.dropActive;
  };
  const drop = (e: DragEvent) => {
    if (!hasNoteDrag(e)) return;
    e.preventDefault();
    e.stopPropagation(); // neither CodeMirror nor a sidebar handler sees it
    delete host.dataset.dropActive;
    const ed = getEditor();
    const id = e.dataTransfer?.getData(NOTE_MIME);
    if (!ed || !id || !accepts(ed)) return;
    if (id === selectedId()) {
      showToast(t("link.drop.self", "A note cannot link to itself"));
      return;
    }
    const entry = getEntry(id);
    if (!entry) return;
    const pos = ed.posAtCoords(e.clientX, e.clientY) ?? ed.getLineView().length;
    ed.applyEdit(
      dropLinkEdit(ed.getLineView(), pos, {
        id,
        label: entry.title,
        title: entry.untitled ? null : entry.title,
      }),
    );
  };
  host.addEventListener("dragover", over, true);
  host.addEventListener("dragleave", leave, true);
  host.addEventListener("drop", drop, true);
  return () => {
    host.removeEventListener("dragover", over, true);
    host.removeEventListener("dragleave", leave, true);
    host.removeEventListener("drop", drop, true);
  };
}
