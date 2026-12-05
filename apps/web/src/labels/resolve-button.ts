// A small floating "Resolve" / "Reopen" button next to the label the caret is in (Formatted and WYSIWYG views).
// It is a CodeMirror tooltip driven by editor state only; it never edits on its own: a click runs the same command
// as the keyboard chord. It is a pointer affordance: it is not in the Tab order (keyboard users have the chord, and
// Esc then Tab must leave the editor), and pressing it keeps focus and caret in the editor.
// It shows only while the caret is strictly inside the label (or its `~~` pair) or the whole label is selected, not
// when the caret merely touches an edge: typing next to a label, or right after inserting one, does not pop it up. The chord still reaches a label
// at the caret's edge. It is hidden when the label cannot be toggled safely, in read-only notes, and while an IME
// composition is active (nothing is inserted; compositionend triggers a refresh).
import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { showTooltip, type Tooltip, type EditorView } from "@codemirror/view";
import { t } from "../i18n";
import { focusField, labelDefsOf, refreshEffect, setLabelsEffect } from "../editor/cm-extensions";
import { chipExtents } from "../editor/chip-model";
import { viewText } from "../editor/doc-text";
import { labelAtCaret, labelToggleEdit } from "./edit";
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
    btn.tabIndex = -1;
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
    const defs = labelDefsOf(state);
    if (!defs.length) return null;
    const text = viewText(state);
    const caret = { from: sel.from, to: sel.to };
    const names = defs.map((d) => d.name);
    // A caret inside the label, or the whole label chip selected as an object.
    const chip = sel.empty
      ? null
      : chipExtents(text, names).find(
          (c) => c.kind === "label" && c.from === sel.from && c.to === sel.to,
        );
    if (!sel.empty && !chip) return null;
    const at = chip ? { from: chip.innerFrom, to: chip.innerFrom } : caret;
    const hit = labelAtCaret(text, at, names, sel.empty);
    if (!hit || !labelToggleEdit(text, at, names)) return null;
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
      return value && next?.create === value.create && next.pos === value.pos ? value : next;
    },
    provide: (f) => showTooltip.compute([f], (state) => state.field(f)),
  });
  return field;
}
