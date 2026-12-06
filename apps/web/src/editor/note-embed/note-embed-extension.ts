// Block note embeds (docs/FORMAT.md 6.6) in the note editor, Formatted and Full modes (Markdown mode shows the source
// only). The `![[ID|text]]` line is replaced by a read-only box showing the other note, except while a selection
// touches the line: then the source is shown so it can be edited (as other live-preview elements reveal their
// markers). The note text is never changed by drawing.
// IME rule (as in the other fields): while a composition is active the decorations are only mapped, never rebuilt;
// compositionend refreshes. Rebuilds also skip when nothing the field draws changed.
import { Prec, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { focusEffect, focusField, refreshEffect, type PreviewCtx } from "../cm-extensions";
import { viewText } from "../doc-text";
import { getNoteEmbedHost } from "./host";
import { noteEmbedBlocks } from "./note-embed-model";
import "./note-embed.css";
import { NoteEmbedWidget } from "./note-embed-widget";

interface Value {
  deco: DecorationSet;
  /** What the decorations were built from, to skip identical rebuilds. */
  key: string;
}

function build(state: EditorState): Value {
  const host = getNoteEmbedHost();
  if (!host) return { deco: Decoration.none, key: "" };
  const text = viewText(state);
  const blocks = noteEmbedBlocks(text);
  const focused = state.field(focusField, false) === true;
  const rootId = host.rootId();
  const out: Range<Decoration>[] = [];
  let key = `${rootId ?? ""}|${state.readOnly ? 1 : 0}`;
  for (const b of blocks) {
    const touched =
      focused && state.selection.ranges.some((r) => r.from <= b.lineTo && r.to >= b.lineFrom);
    key += `|${b.lineFrom}:${b.lineTo}:${touched ? 1 : 0}:${b.source}`;
    if (touched) continue;
    out.push(
      Decoration.replace({
        widget: new NoteEmbedWidget(b.id, b.anchor, b.source, b.text, rootId),
        block: true,
      }).range(b.lineFrom, b.lineTo),
    );
  }
  return { deco: Decoration.set(out, true), key };
}

/** The note-embed field for one editor (pass the editor's own composition context). */
export function noteEmbedExtensions(ctx: PreviewCtx): Extension {
  const field: StateField<Value> = StateField.define<Value>({
    create: (state) => build(state),
    update(v, tr) {
      if (ctx.composing || tr.isUserEvent("input.type.compose")) {
        if (!tr.docChanged) return v;
        return { deco: v.deco.map(tr.changes), key: "" };
      }
      const force = tr.effects.some((e) => e.is(refreshEffect) || e.is(focusEffect));
      if (!force && !tr.docChanged && !tr.selection && tr.startState.readOnly === tr.state.readOnly)
        return v;
      const next = build(tr.state);
      return next.key === v.key && !tr.docChanged ? v : next;
    },
    provide: (f) => Prec.high(EditorView.decorations.from(f, (v) => v.deco)),
  });
  return [field];
}
