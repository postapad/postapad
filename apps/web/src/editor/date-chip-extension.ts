// Clicking a date chip opens the date picker for that mark (the chip is drawn from text that never changes).
// Nothing happens during an IME composition, with a modifier key, or on a read-only editor.
import type { Extension } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { openDatePicker } from "../dates/picker-store";
import type { EditorAdapter } from "./adapter";
import { DATE_CHIP_CLASS } from "./date-chips";
import "./date-chips.css";

export function dateChipExtension(editor: () => EditorAdapter): Extension {
  // A widget's own events are ignored by CodeMirror's handlers, so the listener sits on the content element.
  return ViewPlugin.define((view) => {
    const onDown = (e: MouseEvent): void => {
      const el = e.target instanceof Element ? e.target.closest(`.${DATE_CHIP_CLASS}`) : null;
      if (
        !el ||
        e.button !== 0 ||
        e.ctrlKey ||
        e.metaKey ||
        e.shiftKey ||
        e.altKey ||
        view.composing ||
        view.state.readOnly
      )
        return;
      const kind = el.classList.contains(`${DATE_CHIP_CLASS}-start`) ? "start" : "due";
      e.preventDefault();
      // The picker writes into this very editor (a sticker editor is not the app-wide active one).
      openDatePicker({ scope: "line", kind, pos: view.posAtDOM(el), editor: editor() });
    };
    view.contentDOM.addEventListener("mousedown", onDown);
    return { destroy: () => view.contentDOM.removeEventListener("mousedown", onDown) };
  });
}
