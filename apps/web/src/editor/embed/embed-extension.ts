// Block embeds (docs/FORMAT.md §6.5) in the note editor, for the Formatted and Full modes (Markdown mode shows the
// source only). Loaded through the editor's mode compartment, one field per editor instance.
//
// Formatted: the `![[name]]` line stays visible as text and the box is drawn below it. Full: the box replaces the
// line. Either way the note text is never changed by drawing; the only edits made here are user actions (the box's
// remove button), each one minimal change and one undo step. Typing inside the box edits the attachment, not the note.
// IME rule (as in the other fields): while a composition is active the decorations are only mapped, never rebuilt.
import { isolateHistory } from "@codemirror/commands";
import { Prec, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, keymap, type DecorationSet } from "@codemirror/view";
import { refreshEffect, type PreviewCtx } from "../cm-extensions";
import { editToChanges, viewText } from "../doc-text";
import { blockEmbeds, removeLineEdit, type EmbedBlock } from "./embed-model";
import "./embed.css";
import { EmbedWidget, focusEmbedAt, type EmbedHost } from "./embed-widget";

export type EmbedMode = "formatted" | "full";

interface EmbedValue {
  deco: DecorationSet;
  blocks: readonly EmbedBlock[];
}

const srcLine = Decoration.line({ class: "cm-embed-src" });

/** Removes the embed line whose box sits at `pos` (one undo step; the attachment is kept). */
function removeAt(mode: EmbedMode, field: StateField<EmbedValue>) {
  return (view: EditorView, pos: number): void => {
    if (view.state.readOnly) return;
    const b = view.state
      .field(field, false)
      ?.blocks.find((x) => (mode === "full" ? x.lineFrom : x.lineTo) === pos);
    if (!b) return;
    const state = view.state;
    const edit = removeLineEdit(viewText(state), b.lineFrom, b.lineTo);
    view.dispatch({
      changes: state.changes(editToChanges(state, edit)),
      selection: { anchor: edit.selFrom },
      annotations: isolateHistory.of("full"),
      userEvent: "delete",
      scrollIntoView: true,
    });
    view.focus();
  };
}

function build(
  state: EditorState,
  mode: EmbedMode,
  host: EmbedHost,
  remove: ReturnType<typeof removeAt>,
): EmbedValue {
  const blocks = blockEmbeds(viewText(state));
  const editable = !state.readOnly;
  const out: Range<Decoration>[] = [];
  for (const b of blocks) {
    const widget = new EmbedWidget(b.name, editable, host, remove);
    if (mode === "full") {
      out.push(Decoration.replace({ widget, block: true }).range(b.lineFrom, b.lineTo));
    } else {
      out.push(srcLine.range(b.lineFrom));
      out.push(Decoration.widget({ widget, block: true, side: 1 }).range(b.lineTo));
    }
  }
  return { deco: Decoration.set(out, true), blocks };
}

/** Moves the caret into a box from the line above (Down) or below (Up), when the key would leave that line. */
function enter(mode: EmbedMode, field: StateField<EmbedValue>, dir: "up" | "down") {
  return (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (!sel.empty || view.composing) return false;
    const blocks = view.state.field(field, false)?.blocks ?? [];
    const line = view.state.doc.lineAt(sel.head);
    if (dir === "down") {
      const b = blocks.find((x) =>
        mode === "full" ? x.lineFrom === line.to + 1 : x.lineFrom === line.from,
      );
      if (!b || view.moveVertically(sel, true).head <= line.to) return false;
      return focusEmbedAt(view, mode === "full" ? b.lineFrom : b.lineTo, "start");
    }
    const b = blocks.find((x) => x.lineTo + 1 === line.from);
    if (!b || view.moveVertically(sel, false).head >= line.from) return false;
    return focusEmbedAt(view, mode === "full" ? b.lineFrom : b.lineTo, "end");
  };
}

/**
 * Full mode: Backspace at the start of a non-empty line right after a box, or Delete at the end of a non-empty line
 * right before one, would join that text with the `![[name]]` line and turn the box back into text. They do nothing
 * there (the box has its own remove button); on an empty line they delete it as usual.
 */
function guardJoin(field: StateField<EmbedValue>, key: "Backspace" | "Delete") {
  return (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (!sel.empty || view.composing || view.state.readOnly) return false;
    const line = view.state.doc.lineAt(sel.head);
    if (line.length === 0) return false;
    const blocks = view.state.field(field, false)?.blocks ?? [];
    if (key === "Backspace")
      return sel.head === line.from && blocks.some((b) => b.lineTo + 1 === line.from);
    return sel.head === line.to && blocks.some((b) => b.lineFrom === line.to + 1);
  };
}

/** The embed field and keys for one editor in `mode` (pass the editor's own composition context). */
export function embedExtensions(mode: EmbedMode, ctx: PreviewCtx, host: EmbedHost): Extension {
  // The remover reads the field it belongs to; both are created here, per editor and mode.
  let remove: ReturnType<typeof removeAt> = () => undefined;
  const field: StateField<EmbedValue> = StateField.define<EmbedValue>({
    create: (state) => build(state, mode, host, remove),
    update(v, tr) {
      if (ctx.composing || tr.isUserEvent("input.type.compose")) {
        if (!tr.docChanged) return v;
        // Map only. Block positions are re-read on the next rebuild (compositionend refreshes).
        return { deco: v.deco.map(tr.changes), blocks: v.blocks };
      }
      const force = tr.effects.some((e) => e.is(refreshEffect));
      if (!force && !tr.docChanged && tr.startState.readOnly === tr.state.readOnly) return v;
      return build(tr.state, mode, host, remove);
    },
    provide: (f) => Prec.high(EditorView.decorations.from(f, (v) => v.deco)),
  });
  remove = removeAt(mode, field);
  const keys = [
    { key: "ArrowDown", run: enter(mode, field, "down") },
    { key: "ArrowUp", run: enter(mode, field, "up") },
    ...(mode === "full"
      ? [
          { key: "Backspace", run: guardJoin(field, "Backspace") },
          { key: "Delete", run: guardJoin(field, "Delete") },
        ]
      : []),
  ];
  return [field, Prec.high(keymap.of(keys))];
}
