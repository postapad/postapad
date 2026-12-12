// Block embeds (docs/FORMAT.md §6.5) in the note editor, for the Formatted and Full modes (Markdown mode shows the
// source only). Loaded through the editor's mode compartment, one field per editor instance.
//
// Formatted: the box replaces the `![[name]]` line, like the other chips; the raw text shows (with the box below it)
// only while the selection touches that line. Full: the box always replaces the line. Either way the note text is never changed by drawing; the only edits made here are user actions (the box's
// remove button), each one minimal change and one undo step. Typing inside the box edits the attachment, not the note.
// IME rule (as in the other fields): while a composition is active the decorations are only mapped, never rebuilt.
import { isolateHistory } from "@codemirror/commands";
import {
  Prec,
  StateField,
  type ChangeDesc,
  type EditorState,
  type Extension,
  type Range,
} from "@codemirror/state";
import { Decoration, EditorView, keymap, type DecorationSet } from "@codemirror/view";
import { frozenBySelecting, refreshEffect, type PreviewCtx } from "../cm-extensions";
import { editToChanges, viewText } from "../doc-text";
import { blockEmbeds, removeLineEdit, type EmbedBlock } from "./embed-model";
import "./embed.css";
import { EmbedWidget, focusEmbedAt, type EmbedHost } from "./embed-widget";

export type EmbedMode = "formatted" | "full";

export interface EmbedValue {
  deco: DecorationSet;
  blocks: readonly EmbedBlock[];
  /** Blocks (by lineFrom) whose line is replaced by the box; the others keep their text and the box sits below. */
  replaced: ReadonlySet<number>;
}

/**
 * The value moved through `changes` without a rebuild (during a composition). The block positions move too: the
 * Backspace / Delete guard below reads them, and positions left behind would make it swallow a key on another line.
 */
export function mapValue(v: EmbedValue, changes: ChangeDesc): EmbedValue {
  const from = (p: number) => changes.mapPos(p, 1);
  const to = (p: number) => changes.mapPos(p, -1);
  return {
    deco: v.deco.map(changes),
    blocks: v.blocks.map((b) => ({ ...b, lineFrom: from(b.lineFrom), lineTo: to(b.lineTo) })),
    replaced: new Set([...v.replaced].map(from)),
  };
}

const sameSet = (a: ReadonlySet<number>, b: ReadonlySet<number>): boolean =>
  a.size === b.size && [...a].every((x) => b.has(x));

/** The position the box of `b` is drawn at. */
const boxPos = (v: EmbedValue, b: EmbedBlock): number =>
  v.replaced.has(b.lineFrom) ? b.lineFrom : b.lineTo;

const srcLine = Decoration.line({ class: "cm-embed-src" });

/** Removes the embed line whose box sits at `pos` (one undo step; the attachment is kept). */
function removeAt(mode: EmbedMode, field: StateField<EmbedValue>) {
  return (view: EditorView, pos: number): void => {
    if (view.state.readOnly) return;
    const b = view.state
      .field(field, false)
      ?.blocks.find((x) => boxPos(view.state.field(field), x) === pos);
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
  const replaced = new Set<number>();
  for (const b of blocks) {
    const widget = new EmbedWidget(b.name, editable, host, remove);
    const touched = state.selection.ranges.some((r) => r.from <= b.lineTo && r.to >= b.lineFrom);
    if (mode === "full" || !touched) {
      replaced.add(b.lineFrom);
      out.push(Decoration.replace({ widget, block: true }).range(b.lineFrom, b.lineTo));
    } else {
      out.push(srcLine.range(b.lineFrom));
      out.push(Decoration.widget({ widget, block: true, side: 1 }).range(b.lineTo));
    }
  }
  return { deco: Decoration.set(out, true), blocks, replaced };
}

/** Moves the caret into a box from the line above (Down) or below (Up), when the key would leave that line. */
function enter(field: StateField<EmbedValue>, dir: "up" | "down") {
  return (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (!sel.empty || view.composing) return false;
    const v = view.state.field(field, false);
    const blocks = v?.blocks ?? [];
    const line = view.state.doc.lineAt(sel.head);
    if (dir === "down") {
      // A replaced line is entered from the line above; a line that shows its text is entered from itself.
      const b = blocks.find((x) =>
        v?.replaced.has(x.lineFrom) ? x.lineFrom === line.to + 1 : x.lineFrom === line.from,
      );
      if (!v || !b || view.moveVertically(sel, true).head <= line.to) return false;
      return focusEmbedAt(view, boxPos(v, b), "start");
    }
    const b = blocks.find((x) => x.lineTo + 1 === line.from);
    if (!v || !b || view.moveVertically(sel, false).head >= line.from) return false;
    return focusEmbedAt(view, boxPos(v, b), "end");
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
        // Map only (the keys read the block positions until the next rebuild; compositionend refreshes).
        return mapValue(v, tr.changes);
      }
      if (frozenBySelecting(ctx, tr)) return v; // revealed on release (pointerSelectGate)
      const force = tr.effects.some((e) => e.is(refreshEffect));
      const moved = mode === "formatted" && tr.selection !== undefined;
      if (!force && !tr.docChanged && !moved && tr.startState.readOnly === tr.state.readOnly) {
        return v;
      }
      const next = build(tr.state, mode, host, remove);
      // Only the selection moved: keep the same decorations unless a line was revealed or hidden.
      if (moved && !force && !tr.docChanged && sameSet(next.replaced, v.replaced)) return v;
      return next;
    },
    provide: (f) => Prec.high(EditorView.decorations.from(f, (v) => v.deco)),
  });
  remove = removeAt(mode, field);
  const keys = [
    { key: "ArrowDown", run: enter(field, "down") },
    { key: "ArrowUp", run: enter(field, "up") },
    ...(mode === "full"
      ? [
          { key: "Backspace", run: guardJoin(field, "Backspace") },
          { key: "Delete", run: guardJoin(field, "Delete") },
        ]
      : []),
  ];
  return [field, Prec.high(keymap.of(keys))];
}
