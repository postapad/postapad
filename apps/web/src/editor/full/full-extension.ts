// Full-WYSIWYG mode ("Full"): the CodeMirror side of full-model.ts, loaded through the editor's mode compartment
// (cm-editor.ts). One extension per editor instance, sharing that editor's composition flag.
//
// The view never rewrites the document: the stored text is the same in every mode, so a mode switch changes only
// decorations. The only edits made here are user edits (a table cell, a checkbox click), each one minimal change.
// IME rule (as in Formatted mode): while a composition is active the decorations are only mapped through changes,
// never rebuilt, and nothing moves the caret; compositionend makes the editor dispatch refreshEffect.
import {
  MapMode,
  Prec,
  RangeSetBuilder,
  type ChangeDesc,
  StateField,
  type EditorState,
  type Extension,
  type Range,
  type RangeSet,
} from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import {
  labelDefsOf,
  previewOptionsOf,
  refreshEffect,
  setLabelsEffect,
  setPreviewOptionsEffect,
  type PreviewCtx,
} from "../cm-extensions";
import {
  leavesReveal,
  mathDeco,
  mathRevealField,
  revealMathEffect,
  type MathRange,
} from "../math-widget";
import { viewText } from "../doc-text";
import { fenceFreeze } from "../fence-typing";
import { t } from "../../i18n";
import { TaskWidget } from "../task-widget";
import { atomicRanges, computeFullPreview } from "./full-model";
import { getLinkResolver } from "../links/link-resolver";
import { LinkTitleWidget } from "../links/link-widget";
import type { TableModel } from "./table";
import { TableWidget, focusTableCell, type TableLookup, type TableSize } from "./table-widget";

/** Classes on the editor element in full mode (Formatted-mode styles apply too). */
export const FULL_MODE_CLASS = "cm-formatted cm-full";

class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const s = document.createElement("span");
    s.className = "cm-md-bullet";
    s.textContent = "•";
    return s;
  }
}

/** A thematic break: a rule drawn across the line. A click selects the line, so Delete removes it. */
class RuleWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("div");
    box.className = "cm-full-rule";
    box.appendChild(document.createElement("hr"));
    box.addEventListener("mousedown", (e) => {
      e.preventDefault();
      view.focus();
      const from = view.posAtDOM(box);
      const line = view.state.doc.lineAt(from);
      view.dispatch({ selection: { anchor: line.from, head: line.to } });
    });
    return box;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

/** Placeholder for an image without alt text. Nothing is fetched: the image is never loaded. */
class ImageWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const s = document.createElement("span");
    s.className = "cm-full-image";
    s.textContent = t("editor.full.image", "Image");
    return s;
  }
}

/** A line holding a lone `-` (after indentation and quote markers): a list being started, or a setext underline. */
const LONE_DASH = /^[ \t]*(?:>[ \t]?)*[ \t]*-[ \t]*$/;

/**
 * Rich text (docs/FORMAT.md §2.4 E-6): the line start of a lone `-` the user is typing, while the caret stays on
 * that line and the line is still a lone `-` (`-`, `- `). Under a paragraph line Markdown reads it as a setext
 * underline; while it is set the full view draws that paragraph as a paragraph and the line as typed
 * (computeFullPreview's typingDash), so starting a list does not hide the line, and Backspace removes one
 * character. Leaving the line (or typing a character that makes it something else) ends it; the text is never
 * changed, so a `-` left alone under a paragraph keeps its Markdown meaning. Derived from the transactions only.
 */
export const typingDashField = StateField.define<number | null>({
  create: () => null,
  update(v, tr) {
    const sel = tr.state.selection;
    if (sel.ranges.length > 1 || !sel.main.empty) return null;
    const line = tr.state.doc.lineAt(sel.main.head);
    if (!LONE_DASH.test(line.text)) return null;
    if (v !== null) {
      const at = tr.docChanged ? tr.changes.mapPos(v, -1, MapMode.TrackDel) : v;
      if (at === line.from) return v === at ? v : at;
    }
    // Redo brings the typed `-` back as the same typing; undo needs nothing (it removes it, or leaves the line set).
    if (!tr.docChanged || !(tr.isUserEvent("input.type") || tr.isUserEvent("redo"))) return null;
    // Typed on this line (the `-`, or a space after one).
    let typedHere = false as boolean;
    tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
      if (fromB >= line.from && toB <= line.to) typedHere = true;
    });
    return typedHere ? line.from : null;
  },
});

/** The lone `-` being typed in `state` (Rich text), as its line start. */
export const typingDash = (state: EditorState): number | null =>
  state.field(typingDashField, false) ?? null;

/** Decorations, caret-skipping ranges and table models of the full-mode view. */
export interface FullValue {
  deco: DecorationSet;
  atomic: RangeSet<Decoration>;
  tables: readonly TableModel[];
  /** Per table: its last drawn height, handed on to the table's next widget (see TableWidget.estimatedHeight). */
  sizes: readonly TableSize[];
  /** The formulas drawn as widgets, for the keyboard reveal (ArrowLeft / ArrowRight beside one, Enter on one). */
  math: readonly MathRange[];
}

const bulletDeco = Decoration.replace({ widget: new BulletWidget() });
const hideDeco = Decoration.replace({});
const ruleDeco = Decoration.replace({ widget: new RuleWidget(), block: true });
const imageDeco = Decoration.replace({ widget: new ImageWidget() });
const atomicMark = Decoration.mark({});
const markDecos = new Map<string, Decoration>();
const markDeco = (cls: string) => {
  let d = markDecos.get(cls);
  if (!d) markDecos.set(cls, (d = Decoration.mark({ class: cls })));
  return d;
};
const lineDecos = new Map<string, Decoration>();
const lineDeco = (cls: string) => {
  let d = lineDecos.get(cls);
  if (!d) lineDecos.set(cls, (d = Decoration.line({ class: cls })));
  return d;
};

function build(
  state: EditorState,
  lookup: TableLookup,
  prev?: { value: FullValue; changes: ChangeDesc },
): FullValue {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? undefined;
  const specs = computeFullPreview(viewText(state), tree, labelDefsOf(state), getLinkResolver(), {
    ...(previewOptionsOf(state).math === true ? { math: true } : {}),
    revealed: state.field(mathRevealField, false) ?? null,
    typingDash: typingDash(state),
  });
  const editable = !state.readOnly;
  const out: Range<Decoration>[] = [];
  const tables: TableModel[] = [];
  const sizes: TableSize[] = [];
  const math: MathRange[] = [];
  const known = new Map<number, TableSize>();
  prev?.value.tables.forEach((t, i) => {
    const size = prev.value.sizes[i];
    if (size) known.set(prev.changes.mapPos(t.from, 1), size);
  });
  for (const s of specs) {
    if (s.type === "line") out.push(lineDeco(s.cls).range(s.at));
    else if (s.type === "table") {
      const size = known.get(s.model.from) ?? { px: -1 };
      tables.push(s.model);
      sizes.push(size);
      const widget = new TableWidget(s.model, editable, lookup, size, {
        labels: labelDefsOf(state),
        resolve: getLinkResolver(),
      });
      out.push(Decoration.replace({ widget, block: true }).range(s.model.from, s.model.to));
    } else if (s.to <= s.from) continue;
    else if (s.type === "hide") out.push(hideDeco.range(s.from, s.to));
    else if (s.type === "rule") out.push(ruleDeco.range(s.from, s.to));
    else if (s.type === "image") out.push(imageDeco.range(s.from, s.to));
    else if (s.type === "bullet") out.push(bulletDeco.range(s.from, s.to));
    else if (s.type === "math") {
      math.push({ from: s.from, to: s.to });
      out.push(
        mathDeco(s.tex, state.sliceDoc(s.from, s.to), s.display, s.block).range(s.from, s.to),
      );
    } else if (s.type === "chiptext")
      out.push(
        Decoration.replace({ widget: new LinkTitleWidget(s.text, s.cls, s.title) }).range(
          s.from,
          s.to,
        ),
      );
    else if (s.type === "task")
      out.push(
        Decoration.replace({ widget: new TaskWidget(s.checked, editable) }).range(s.from, s.to),
      );
    else out.push(markDeco(s.cls).range(s.from, s.to));
  }
  const atomic = new RangeSetBuilder<Decoration>();
  for (const r of atomicRanges(specs)) atomic.add(r.from, r.to, atomicMark);
  return { deco: Decoration.set(out, true), atomic: atomic.finish(), tables, sizes, math };
}

/** The value carried through a change without rebuilding (composition, a fence being typed). */
function mapOnly(v: FullValue, changes: ChangeDesc): FullValue {
  return {
    ...v,
    deco: v.deco.map(changes),
    atomic: v.atomic.map(changes),
    math: v.math.map((r) => ({ from: changes.mapPos(r.from, 1), to: changes.mapPos(r.to, -1) })),
  };
}

/**
 * The full-mode field for one editor. `ctx.composing` is that editor's own composition flag (set by its
 * compositionstart/compositionend listeners), so two editors never share IME state.
 */
export function fullModeField(ctx: PreviewCtx): StateField<FullValue> {
  const lookup: TableLookup = (view, from) =>
    view.state.field(field, false)?.tables.find((t) => t.from === from) ?? null;
  const field: StateField<FullValue> = StateField.define<FullValue>({
    create: (state) => build(state, lookup),
    update(v, tr) {
      // A table cell writes its text while it composes (blur, page hidden): that composition is in the cell, which
      // the widget leaves alone, and the table models must follow the change (a stale cell range doubles text).
      const tableEdit = tr.isUserEvent("input.type.table") || tr.isUserEvent("input.table");
      if ((ctx.composing && !tableEdit) || tr.isUserEvent("input.type.compose")) {
        // Map only: rebuilding around an active composition drops or doubles characters.
        if (!tr.docChanged) return v;
        return mapOnly(v, tr.changes);
      }
      // An opening code fence being typed (fence-typing.ts): map only, so the rest of the note does not flash as
      // code; rebuilt once Enter or leaving the line decides on it.
      const fence = fenceFreeze(tr);
      if (fence.map) {
        if (!tr.docChanged) return v;
        return mapOnly(v, tr.changes);
      }
      // The formula being edited shows its source until the caret leaves it (math-widget.ts).
      const reveal = tr.startState.field(mathRevealField, false) ?? null;
      const force =
        fence.rebuild ||
        typingDash(tr.startState) !== typingDash(tr.state) ||
        tr.effects.some(
          (e) =>
            e.is(refreshEffect) ||
            e.is(setLabelsEffect) ||
            e.is(setPreviewOptionsEffect) ||
            e.is(revealMathEffect),
        ) ||
        (tr.selection !== undefined && leavesReveal(reveal, tr.newSelection.main));
      if (!force && !tr.docChanged && tr.startState.readOnly === tr.state.readOnly) return v;
      return build(tr.state, lookup, { value: v, changes: tr.changes });
    },
    provide: (f) => [
      EditorView.decorations.from(f, (v) => v.deco),
      EditorView.atomicRanges.of((view) => view.state.field(f, false)?.atomic ?? Decoration.none),
    ],
  });
  return field;
}

/**
 * Keyboard way into a formula (a click does the same, math-widget.ts): ArrowLeft right after a formula or ArrowRight
 * right before one shows its source with the caret at that edge; Enter with a formula selected (Shift+arrows) shows it
 * with the caret at its end. Never during a composition, never read-only; any other Enter stays a line break.
 */
function revealFormula(field: StateField<FullValue>, key: "ArrowLeft" | "ArrowRight" | "Enter") {
  return (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (view.composing || view.state.readOnly) return false;
    const math = view.state.field(field, false)?.math ?? [];
    const hit =
      key === "Enter"
        ? math.find((r) => r.from === sel.from && r.to === sel.to && !sel.empty)
        : sel.empty
          ? math.find((r) => (key === "ArrowLeft" ? r.to : r.from) === sel.head)
          : undefined;
    if (!hit) return false;
    view.dispatch({
      selection: { anchor: key === "ArrowRight" ? hit.from : hit.to },
      effects: revealMathEffect.of(hit),
      userEvent: "select",
      scrollIntoView: true,
    });
    return true;
  };
}

type ArrowKey = "ArrowDown" | "ArrowUp" | "ArrowRight" | "ArrowLeft";

/**
 * Arrow keys at the edge of a table move the caret into it: Down from the line above lands in its first cell, Up
 * from the line below in its last row; Right / Left from the end / start of the neighbouring line likewise. Only
 * when the key would leave the line anyway (a wrapped line keeps its own vertical movement), never in a composition.
 */
function enterTable(field: StateField<FullValue>, key: ArrowKey) {
  return (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (!sel.empty || view.composing || view.state.readOnly) return false;
    const tables = view.state.field(field, false)?.tables ?? [];
    const line = view.state.doc.lineAt(sel.head);
    if (key === "ArrowDown" || key === "ArrowRight") {
      const t = tables.find((x) => x.from === line.to + 1);
      if (!t) return false;
      if (key === "ArrowRight" && sel.head !== line.to) return false;
      if (key === "ArrowDown" && view.moveVertically(sel, true).head <= line.to) return false;
      return focusTableCell(view, t.from, "first");
    }
    const t = tables.find((x) => x.to + 1 === line.from);
    if (!t) return false;
    if (key === "ArrowLeft" && sel.head !== line.from) return false;
    if (key === "ArrowUp" && view.moveVertically(sel, false).head >= line.from) return false;
    return focusTableCell(view, t.from, "last");
  };
}

/** Full-mode extensions for one editor (pass the editor's own composition context). */
export function fullModeExtensions(field: StateField<FullValue>): Extension {
  const keys: ArrowKey[] = ["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"];
  return [
    typingDashField,
    field,
    mathRevealField,
    EditorView.editorAttributes.of({ class: FULL_MODE_CLASS }),
    Prec.high(keymap.of(keys.map((key) => ({ key, run: enterTable(field, key) })))),
    Prec.high(
      keymap.of(
        (["ArrowLeft", "ArrowRight", "Enter"] as const).map((key) => ({
          key,
          run: revealFormula(field, key),
        })),
      ),
    ),
  ];
}
