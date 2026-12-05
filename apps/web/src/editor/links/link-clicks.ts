// Clicking a link in the editor, in every mode. A plain click is a plain click: it places the caret, so the text of a
// link stays editable. Ctrl+click (Cmd+click on a Mac) opens it: a note link opens that note in the app, an outside
// link opens a new tab. Nothing here navigates the editor's own window.
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { linkAt, type LinkHit } from "../full/full-links";
import { TABLE_CELL_CLASS, TABLE_WRAP_CLASS } from "../full/table-widget";

/** What the editor does with a link the user opened. */
export type OpenLink = (hit: LinkHit) => void;

const LINK_ELEMENTS = ".cm-md-link, .cm-md-notelink";

export function linkClicks(openLink: OpenLink, mac: () => boolean): Extension {
  return EditorView.domEventHandlers({
    click(e, view) {
      const target = e.target;
      const modifier = mac() ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (
        e.button !== 0 ||
        !modifier ||
        e.shiftKey ||
        e.altKey ||
        view.composing ||
        !(target instanceof Element)
      )
        return false;
      if (target.closest(`.${TABLE_CELL_CLASS}, .${TABLE_WRAP_CLASS}`)) return false;
      if (!view.state.selection.main.empty) return false;
      const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
      const hit = linkAt(view.state, pos, target.closest(LINK_ELEMENTS) !== null);
      if (!hit) return false;
      e.preventDefault();
      openLink(hit);
      return true;
    },
  });
}
