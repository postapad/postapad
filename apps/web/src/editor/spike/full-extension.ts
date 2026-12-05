// Full-WYSIWYG prototype (dev page only): the prototype edit rules on top of the app editor's full mode. Appended
// to an editor state with StateEffect.appendConfig by the dev harness; the app editor never loads it.
//
// Rules (prototype, see ../full/edit-rules.ts): typing at the end of bold/italic/strike continues the format,
// Backspace at the start of a block removes its hidden prefix, and deleting the last character of a mark removes
// its markers. None of them runs during an IME composition.
import { EditorSelection, EditorState, Prec, type Extension } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { backspaceBlockPrefix, emptyMarkAround, insertionPoint } from "../full/edit-rules";

/** `composing` reports the editor's own composition state. */
export function prototypeEditRules(composing: () => boolean): Extension[] {
  /**
   * Caret side at the edge of a bold/italic/strike element: a caret that lands just after a hidden closing marker
   * moves inside it (typing continues the format), unless it arrived there from the inner side (ArrowRight at the
   * edge = leave the format). Selection-only transactions.
   */
  const caretSide = EditorState.transactionFilter.of((tr) => {
    if (composing() || tr.docChanged || !tr.selection) return tr;
    const sel = tr.newSelection.main;
    if (!sel.empty || tr.newSelection.ranges.length > 1) return tr;
    const text = tr.startState.doc.toString();
    const tree = ensureSyntaxTree(tr.startState, tr.startState.doc.length, 50) ?? undefined;
    const inner = insertionPoint(text, sel.head, false, tree);
    if (inner === sel.head) return tr;
    const prev = tr.startState.selection.main;
    if (prev.empty && prev.head === inner) return tr; // stepped out on purpose
    return [tr, { selection: EditorSelection.cursor(inner), sequential: true }];
  });

  /** Deleting the last character of a bold/italic/strike element removes its now-empty markers too. */
  const emptyMarkCleanup = EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || !tr.isUserEvent("delete") || composing()) return tr;
    const head = tr.newSelection.main.head;
    const r = emptyMarkAround(tr.newDoc.toString(), head);
    if (!r) return tr;
    return [tr, { changes: { from: r.from, to: r.to }, sequential: true }];
  });

  // Before the default Backspace (appended extensions come after the editor's own keymaps).
  const backspace = Prec.high(
    keymap.of([
      {
        key: "Backspace",
        run(view) {
          const sel = view.state.selection.main;
          if (!sel.empty || view.composing || composing()) return false;
          const change = backspaceBlockPrefix(view.state.doc.toString(), sel.head);
          if (!change) return false;
          view.dispatch({ changes: change, userEvent: "delete.prefix", scrollIntoView: true });
          return true;
        },
      },
    ]),
  );

  return [caretSide, emptyMarkCleanup, backspace];
}
