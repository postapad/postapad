// Clicking a link in the editor, in every mode. Ctrl+click (Cmd+click on a Mac) opens it: a note link opens that note
// in the app, an outside link opens a new tab (the default browser in the desktop app). A plain click places the
// caret, so the text of a link stays editable, except on an outside link drawn as a link in Formatted or WYSIWYG mode
// (its markers hidden): there a plain click opens it, and the caret goes in with the keyboard or a click beside it
// (which, in Formatted mode, shows the link as typed). Nothing here navigates the editor's own window.
import { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";
import { linkAt, type LinkHit } from "../full/full-links";
import { TABLE_CELL_CLASS, TABLE_WRAP_CLASS } from "../full/table-widget";

/** What the editor does with a link the user opened. */
export type OpenLink = (hit: LinkHit) => void;

const LINK_ELEMENTS = ".cm-md-link, .cm-md-notelink";
/** An outside link drawn as a link in Formatted mode (live-preview.ts). */
export const OUTSIDE_LINK_CLASS = "cm-md-link";

const plainButton = (e: MouseEvent) =>
  e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;

/** The outside link under a plain click on a drawn link, or null (then the click places the caret as usual). */
function plainHit(e: MouseEvent, view: EditorView): LinkHit | null {
  const target = e.target;
  if (!plainButton(e) || view.composing || !(target instanceof Element)) return null;
  if (!target.closest(`.cm-formatted .${OUTSIDE_LINK_CLASS}, .cm-full .${OUTSIDE_LINK_CLASS}`))
    return null;
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
  const hit = linkAt(view.state, pos, true);
  return hit?.kind === "url" ? hit : null;
}

/** `plain`: a plain click on a drawn outside link opens it (Formatted and WYSIWYG modes). */
export function linkClicks(openLink: OpenLink, mac: () => boolean, plain = false): Extension {
  return EditorView.domEventHandlers({
    mousedown(e, view) {
      // The caret stays where it is: placing it on the link would show the link as typed under the pointer.
      if (!plain || !plainHit(e, view)) return false;
      e.preventDefault();
      return true;
    },
    click(e, view) {
      if (plain) {
        const hit = plainHit(e, view);
        if (hit) {
          e.preventDefault();
          openLink(hit);
          return true;
        }
      }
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
