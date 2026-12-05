// Hides the BOM + frontmatter block (the locked prefix) from the editor view. The document text is never touched:
// the block stays in the document, is replaced by an empty block decoration and is atomic, so the caret and
// arrow keys skip it. The decoration changes only through an explicit effect (a note switch, a metadata update
// or the View toggle), never while an IME composition is running (the editor defers those).
import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";

/** Hide [0, to) (0 shows everything again). */
export const setHiddenPrefix = StateEffect.define<number>();

const hide = Decoration.replace({ block: true });

export const hiddenPrefixField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects)
      if (e.is(setHiddenPrefix)) {
        return e.value > 0 ? Decoration.set([hide.range(0, e.value)]) : Decoration.none;
      }
    return tr.docChanged ? value.map(tr.changes) : value;
  },
  provide: (f) => [
    EditorView.decorations.from(f),
    EditorView.atomicRanges.of((view) => view.state.field(f)),
  ],
});
