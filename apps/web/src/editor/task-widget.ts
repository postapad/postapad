// Checkbox widget for task items ("- [ ] " / "- [x] ") in Formatted mode. DOM APIs only (never innerHTML).
// A click flips the box character in the document ([ ] <-> [x]) and writes or removes the resolve time at the end of
// the line (FORMAT.md 6.4) as one undoable edit; nothing else in the text changes. Keyboard: Mod+Enter (the "check" command).
import { isolateHistory } from "@codemirror/commands";
import { EditorView, WidgetType } from "@codemirror/view";
import { findCheckboxes, parseNote, toggleCheckboxChanges } from "@postapad/core";
import { t } from "../i18n";
import { doneNow, stampNow } from "../labels/stamp";
import { viewText } from "./doc-text";
import { labelDefsOf } from "./cm-extensions";

export class TaskWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly interactive: boolean,
  ) {
    super();
  }

  override eq(other: TaskWidget): boolean {
    return other.checked === this.checked && other.interactive === this.interactive;
  }

  /**
   * A toggle (click, keyboard, undo, sync) keeps the box element and only flips its state, so the cubical style
   * can animate the change (styles/cubical-motion-content.css) and the line keeps its DOM. No new decoration;
   * the box is never part of an IME composition.
   */
  override updateDOM(dom: HTMLElement): boolean {
    const box = dom.querySelector("input");
    if (!box) return false;
    box.checked = this.checked;
    box.disabled = !this.interactive;
    return true;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("span");
    wrap.className = "cm-md-task";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = this.checked;
    box.tabIndex = -1;
    box.setAttribute("aria-label", t("editor.task.done", "Done"));
    box.disabled = !this.interactive;
    // Keep the caret and the focus where they are: the click edits the document directly.
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("click", (e) => {
      // The note is the truth: when the toggle is refused (read-only, IME composition), the browser's own toggle
      // is cancelled. When it happens, the box keeps the browser's toggle, which is the new state: cancelling
      // it would restore the old state onto this box after the click (updateDOM keeps the box element).
      if (!toggleTaskAt(view, view.posAtDOM(wrap))) e.preventDefault();
    });
    wrap.appendChild(box);
    return wrap;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

/**
 * Flip the box of the task item whose widget starts at `pos` (looked up now: the text may have moved). One
 * transaction, one undo step: the box character and, when stamps are on, the time at the end of the line
 * (docs/FORMAT.md 6.4); unchecking removes that time. Nothing happens during an IME composition.
 */
export function toggleTaskAt(view: EditorView, pos: number): boolean {
  if (view.state.readOnly || view.composing) return false;
  const line = view.state.doc.lineAt(pos);
  const idx = line.text.indexOf("[", pos - line.from);
  if (idx < 0) return false;
  const at = line.from + idx + 1;
  const cur = view.state.doc.sliceString(at, at + 1);
  if (cur !== " " && cur !== "x" && cur !== "X") return false;
  const text = viewText(view.state);
  const body = parseNote(text).source.body;
  const start = text.length - body.length;
  const index = findCheckboxes(body).findIndex((c) => c.offset === at - start);
  const names = labelDefsOf(view.state).map((d) => d.name);
  const changes =
    index < 0
      ? [{ from: at, to: at + 1, insert: cur === " " ? "x" : " " }]
      : toggleCheckboxChanges(body, index, stampNow(), names, doneNow()).map((c) => ({
          from: c.from + start,
          to: c.to + start,
          insert: c.insert,
        }));
  if (changes.length === 0) return false;
  view.dispatch({
    changes,
    annotations: isolateHistory.of("full"),
    userEvent: "input.toggle",
  });
  return true;
}
