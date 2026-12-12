// Block note embeds (docs/FORMAT.md 6.6) in the note editor, Formatted and Full modes (Markdown mode shows the source
// only). The `![[ID|text]]` line is replaced by a read-only box showing the other note, except while a selection
// touches the line: then the source is shown so it can be edited (as other live-preview elements reveal their
// markers). The note text is never changed by drawing.
// IME rule (as in the other fields): while a composition is active the decorations are only mapped, never rebuilt;
// compositionend refreshes. Rebuilds also skip when nothing the field draws changed.
import {
  Facet,
  Prec,
  StateField,
  type EditorState,
  type Extension,
  type Range,
} from "@codemirror/state";
import { Decoration, EditorView, keymap, type DecorationSet } from "@codemirror/view";
import {
  focusEffect,
  focusField,
  frozenBySelecting,
  refreshEffect,
  type PreviewCtx,
} from "../cm-extensions";
import { viewText } from "../doc-text";
import { getNoteEmbedDisplay } from "./display";
import { getNoteEmbedHost } from "./host";
import { noteEmbedBlocks } from "./note-embed-model";
import "./note-embed.css";
import { NoteEmbedChipWidget } from "./note-embed-chip";
import { NoteEmbedWidget } from "./note-embed-widget";
import { NoteEmbedEditWidget } from "./note-embed-edit-widget";
import { getNoteEmbedEdit } from "./inline-edit";

/** Set in an inner editor ("edit inline"): its own note embeds stay read-only boxes (one level of editing only). */
export const nestedNoteEditor = Facet.define<boolean, boolean>({
  combine: (values) => values.some(Boolean),
});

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
  const display = getNoteEmbedDisplay();
  // "Edit inline": boxes become editors of the embedded note, one level deep (an inner editor draws read-only boxes).
  const edit = display === "inline" && getNoteEmbedEdit() && !state.facet(nestedNoteEditor);
  let key = `${rootId ?? ""}|${state.readOnly ? 1 : 0}|${display}|${edit ? 1 : 0}`;
  for (const b of blocks) {
    const touched =
      focused && state.selection.ranges.some((r) => r.from <= b.lineTo && r.to >= b.lineFrom);
    key += `|${b.lineFrom}:${b.lineTo}:${touched ? 1 : 0}:${b.source}`;
    if (touched) continue;
    // How a block embed is drawn: a one-line link ("show as links"), an editor of the embedded note ("edit inline"),
    // or the read-only box (view settings `noteEmbedDisplay`, `noteEmbedEdit`).
    const widget =
      display === "link"
        ? new NoteEmbedChipWidget(b.id, b.anchor, b.source, b.text, rootId)
        : edit
          ? new NoteEmbedEditWidget(b.id, b.anchor, b.source, b.text, rootId)
          : new NoteEmbedWidget(b.id, b.anchor, b.source, b.text, rootId);
    out.push(
      Decoration.replace({
        widget,
        block: true,
      }).range(b.lineFrom, b.lineTo),
    );
  }
  return { deco: Decoration.set(out, true), key };
}

/**
 * Backspace at the start of a non-empty line right after a drawn embed, or Delete at the end of a non-empty line right
 * before one, would join that text with the `![[...]]` line and silently turn the box back into text. They reveal the
 * embed's source instead (the caret moves onto the embed line); a second key press then edits it as text. An empty
 * line is deleted as usual. Nothing is ever deleted here.
 */
export function revealInsteadOfJoin(key: "Backspace" | "Delete") {
  return (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (!sel.empty || view.composing || view.state.readOnly || !getNoteEmbedHost()) return false;
    const line = view.state.doc.lineAt(sel.head);
    if (line.length === 0) return false;
    const blocks = noteEmbedBlocks(viewText(view.state));
    const hit =
      key === "Backspace"
        ? sel.head === line.from && blocks.find((b) => b.lineTo + 1 === line.from)
        : sel.head === line.to && blocks.find((b) => b.lineFrom === line.to + 1);
    if (!hit) return false;
    view.dispatch({ selection: { anchor: hit.lineTo }, scrollIntoView: true });
    return true;
  };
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
      if (frozenBySelecting(ctx, tr)) return v; // revealed on release (pointerSelectGate)
      const force = tr.effects.some((e) => e.is(refreshEffect) || e.is(focusEffect));
      if (!force && !tr.docChanged && !tr.selection && tr.startState.readOnly === tr.state.readOnly)
        return v;
      const next = build(tr.state);
      return next.key === v.key && !tr.docChanged ? v : next;
    },
    provide: (f) => Prec.high(EditorView.decorations.from(f, (v) => v.deco)),
  });
  return [
    field,
    Prec.high(
      keymap.of([
        { key: "Backspace", run: revealInsteadOfJoin("Backspace") },
        { key: "Delete", run: revealInsteadOfJoin("Delete") },
      ]),
    ),
  ];
}
