// Full-WYSIWYG mode ("Full"): the CodeMirror side of full-model.ts, loaded through the editor's mode compartment
// (cm-editor.ts). One extension per editor instance, sharing that editor's composition flag.
//
// The view never rewrites the document: the stored text is the same in every mode, so a mode switch changes only
// decorations. The only edits made here are user edits (a table cell, a checkbox click), each one minimal change.
// IME rule (as in Formatted mode): while a composition is active the decorations are only mapped through changes,
// never rebuilt, and nothing moves the caret; compositionend makes the editor dispatch refreshEffect.
import {
  RangeSetBuilder,
  StateField,
  type EditorState,
  type Extension,
  type Range,
  type RangeSet,
} from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { labelDefsOf, refreshEffect, setLabelsEffect, type PreviewCtx } from "../cm-extensions";
import { viewText } from "../doc-text";
import { TaskWidget } from "../task-widget";
import { atomicRanges, computeFullPreview } from "./full-model";
import type { TableModel } from "./table";
import { TableWidget, type TableLookup } from "./table-widget";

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

/** Decorations, caret-skipping ranges and table models of the full-mode view. */
export interface FullValue {
  deco: DecorationSet;
  atomic: RangeSet<Decoration>;
  tables: readonly TableModel[];
}

const bulletDeco = Decoration.replace({ widget: new BulletWidget() });
const hideDeco = Decoration.replace({});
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

function build(state: EditorState, lookup: TableLookup): FullValue {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? undefined;
  const specs = computeFullPreview(viewText(state), tree, labelDefsOf(state));
  const editable = !state.readOnly;
  const out: Range<Decoration>[] = [];
  const tables: TableModel[] = [];
  for (const s of specs) {
    if (s.type === "line") out.push(lineDeco(s.cls).range(s.at));
    else if (s.type === "table") {
      tables.push(s.model);
      const widget = new TableWidget(s.model, editable, lookup);
      out.push(Decoration.replace({ widget, block: true }).range(s.model.from, s.model.to));
    } else if (s.to <= s.from) continue;
    else if (s.type === "hide") out.push(hideDeco.range(s.from, s.to));
    else if (s.type === "bullet") out.push(bulletDeco.range(s.from, s.to));
    else if (s.type === "task")
      out.push(
        Decoration.replace({ widget: new TaskWidget(s.checked, editable) }).range(s.from, s.to),
      );
    else out.push(markDeco(s.cls).range(s.from, s.to));
  }
  const atomic = new RangeSetBuilder<Decoration>();
  for (const r of atomicRanges(specs)) atomic.add(r.from, r.to, atomicMark);
  return { deco: Decoration.set(out, true), atomic: atomic.finish(), tables };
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
      if (ctx.composing || tr.isUserEvent("input.type.compose")) {
        // Map only: rebuilding around an active composition drops or doubles characters.
        if (!tr.docChanged) return v;
        return { deco: v.deco.map(tr.changes), atomic: v.atomic.map(tr.changes), tables: v.tables };
      }
      const force = tr.effects.some((e) => e.is(refreshEffect) || e.is(setLabelsEffect));
      if (!force && !tr.docChanged && tr.startState.readOnly === tr.state.readOnly) return v;
      return build(tr.state, lookup);
    },
    provide: (f) => [
      EditorView.decorations.from(f, (v) => v.deco),
      EditorView.atomicRanges.of((view) => view.state.field(f, false)?.atomic ?? Decoration.none),
    ],
  });
  return field;
}

/** Full-mode extensions for one editor (pass the editor's own composition context). */
export function fullModeExtensions(field: StateField<FullValue>): Extension {
  return [field, EditorView.editorAttributes.of({ class: FULL_MODE_CLASS })];
}
