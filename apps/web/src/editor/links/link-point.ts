// The note link under a point of the editor (the context menu of a note-link chip).
import type { EditorView } from "@codemirror/view";
import { linkAt, type LinkHit } from "../full/full-links";
import { TABLE_CELL_CLASS, TABLE_WRAP_CLASS } from "../full/table-widget";

export function linkHitAtPoint(
  view: EditorView,
  x: number,
  y: number,
  target: Element,
): LinkHit | null {
  if (view.composing || !target.closest(".cm-md-notelink")) return null;
  if (target.closest(`.${TABLE_CELL_CLASS}, .${TABLE_WRAP_CLASS}`)) return null;
  const hit = linkAt(view.state, view.posAtCoords({ x, y }, false), true);
  return hit?.kind === "note" ? hit : null;
}
