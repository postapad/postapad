// Pasting text that holds defined labels from outside Postapad. The paste itself is never intercepted: it goes
// in exactly as the browser and CodeMirror handle it (so Korean input, line endings and undo are untouched).
// Afterwards a non-modal toast offers "Paste as text", which escapes each pasted label as `\[name]` (FORMAT.md
// 6.2: an escaped bracket is not a label) in ONE transaction. Copy and paste within Postapad is not offered
// the toast (the pasted text equals what was last copied here).
//
// IME: the paste handler returns immediately while a composition is active, never calls preventDefault,
// never dispatches, and never listens to composition or key events. The only edit this makes is run from a
// click on the toast action, and it does nothing if a composition is active then or the pasted text changed.
import { Transaction, type EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { findLabelMatches } from "@postapad/core";
import { t } from "../i18n";
import { showToast } from "../shell/toast";

const lf = (s: string): string => s.replace(/\r\n?/g, "\n");

/** The offsets (in `text`) of each defined label's `[`: a `` there turns the label into plain text. */
export function escapePositions(text: string, names: readonly string[]): number[] {
  return findLabelMatches(text, names).map((m) => m.from);
}

/** `names`: the label names of the note in `state` (the vault's plus the note's local labels). */
export function pasteLabelsExtension(names: (state: EditorState) => readonly string[]): Extension {
  let lastCopied: string | null = null;
  let pending: { text: string; count: number } | null = null;
  const remember = (_e: Event, view: EditorView): boolean => {
    const { from, to } = view.state.selection.main;
    lastCopied = from === to ? null : lf(view.state.sliceDoc(from, to));
    return false;
  };
  return [
    EditorView.domEventHandlers({
      copy: remember,
      cut: remember,
      paste(event, view) {
        pending = null;
        if (view.composing || view.compositionStarted) return false;
        const text = lf(event.clipboardData?.getData("text/plain") ?? "");
        if (!text.includes("[") || text === lastCopied) return false;
        const count = findLabelMatches(text, names(view.state)).length;
        if (count > 0) pending = { text, count };
        return false; // the paste goes in as usual
      },
    }),
    EditorView.updateListener.of((u) => {
      const p = pending;
      if (!p || !u.docChanged) return;
      pending = null;
      if (!u.transactions.some((tr) => tr.isUserEvent("input.paste"))) return;
      let range: { from: number; to: number } | null = null;
      u.changes.iterChanges((_fa, _ta, fromB, toB, inserted) => {
        if (lf(inserted.toString()) === p.text) range = { from: fromB, to: toB };
      });
      const at = range as { from: number; to: number } | null;
      if (!at) return;
      const view = u.view;
      showToast(
        t("label.paste.toast", "{n} labels were pasted.", { n: p.count }),
        {
          label: t("label.paste.asText", "Paste as text"),
          run: () => {
            if (view.composing || view.compositionStarted) return;
            if (lf(view.state.sliceDoc(at.from, at.to)) !== p.text) return;
            const slice = view.state.sliceDoc(at.from, at.to);
            const changes = escapePositions(slice, names(view.state)).map((o) => ({
              from: at.from + o,
              insert: "\\",
            }));
            if (changes.length === 0) return;
            view.dispatch({
              changes,
              annotations: Transaction.userEvent.of("input.paste.escape"),
            });
          },
        },
        8000,
      );
    }),
  ];
}
