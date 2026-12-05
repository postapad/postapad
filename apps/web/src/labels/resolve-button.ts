// A small floating "Resolve" / "Reopen" button next to the label the caret touches (Formatted and WYSIWYG views).
// It is a CodeMirror tooltip driven by editor state only; it never edits on its own: a click (or Enter / Space while
// the button has keyboard focus) runs the same command as the keyboard chord. While an IME composition is active the
// button is hidden and nothing is inserted; compositionend triggers a refresh that brings it back.
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { showTooltip, type Tooltip, type EditorView } from "@codemirror/view";
import { t } from "../i18n";
import { focusField, labelDefsOf, refreshEffect, setLabelsEffect } from "../editor/cm-extensions";
import { viewText } from "../editor/doc-text";
import { labelAtCaret } from "./edit";
import "./resolve-button.css";

export interface ResolveButtonOptions {
  composing: () => boolean;
  /** Run the resolve / reopen command (commits nothing itself; the command does). */
  run: () => void;
}

function makeCreate(resolved: boolean, run: () => void): Tooltip["create"] {
  return (view: EditorView) => {
    const dom = view.dom.ownerDocument.createElement("div");
    dom.className = "cm-label-resolve";
    const btn = view.dom.ownerDocument.createElement("button");
    btn.type = "button";
    btn.className = "cm-label-resolve-btn";
    btn.textContent = resolved
      ? t("editor.label.reopen", "Reopen")
      : t("editor.label.resolve", "Resolve");
    btn.title = resolved
      ? t("editor.label.reopenHint", "Reopen this label (remove the strikethrough)")
      : t("editor.label.resolveHint", "Resolve this label (strike it through)");
    // Keep the caret and focus in the editor when the pointer presses the button.
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", () => run());
    dom.appendChild(btn);
    return { dom };
  };
}

export function labelResolveButton(opts: ResolveButtonOptions): Extension {
  const createResolve = makeCreate(false, opts.run);
  const createReopen = makeCreate(true, opts.run);
  const compute = (state: EditorState): Tooltip | null => {
    if (opts.composing() || state.readOnly || !state.field(focusField, false)) return null;
    const sel = state.selection.main;
    if (!sel.empty) return null;
    const defs = labelDefsOf(state);
    if (!defs.length) return null;
    const hit = labelAtCaret(
      viewText(state),
      { from: sel.from, to: sel.to },
      defs.map((d) => d.name),
    );
    if (!hit) return null;
    return {
      pos: hit.to,
      above: false,
      create: hit.resolved ? createReopen : createResolve,
    };
  };
  const field = StateField.define<Tooltip | null>({
    create: compute,
    update(value, tr) {
      if (opts.composing() || tr.isUserEvent("input.type.compose")) return null;
      const force = tr.effects.some(
        (e: StateEffect<unknown>) => e.is(refreshEffect) || e.is(setLabelsEffect),
      );
      // Focus changes arrive through focusField's own effect, which also changes the transaction's effects.
      if (!force && !tr.docChanged && !tr.selection && !tr.effects.length) return value;
      const next = compute(tr.state);
      return next && value && next.create === value.create && next.pos === value.pos ? value : next;
    },
    provide: (f) => showTooltip.compute([f], (state) => state.field(f)),
  });
  return field;
}
