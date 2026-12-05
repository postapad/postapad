// Full-WYSIWYG mode on CodeMirror (prototype): the CodeMirror side of full-model.ts. Added to an editor state
// with StateEffect.appendConfig (dev harness only); the production editor never loads it.
//
// The document is never rewritten by the view: every change below is a user edit (typing, Backspace, a table
// cell edit, a checkbox click), applied as an ordinary minimal change. IME rule as in Formatted mode: while a
// composition is active the decorations are only mapped, never rebuilt, and the caret is never moved.
import {
  EditorSelection,
  EditorState,
  RangeSet,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Range,
} from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { TaskWidget } from "../task-widget";
import {
  atomicRanges,
  backspaceBlockPrefix,
  computeFullPreview,
  emptyMarkAround,
  insertionPoint,
} from "./full-model";
import { cellChange, type TableModel } from "./table";

const refreshFull = StateEffect.define<null>();

interface Ctx {
  composing: boolean;
}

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

/**
 * A GFM table drawn as an HTML table. Each cell is a small plain-text editable region; its text is written back
 * to the cell's own source range when the cell loses focus or on Enter/Tab (never during an IME composition).
 * DOM APIs only (textContent, never innerHTML).
 */
class TableWidget extends WidgetType {
  constructor(readonly model: TableModel) {
    super();
  }
  override eq(other: TableWidget): boolean {
    return JSON.stringify(other.model.rows) === JSON.stringify(this.model.rows);
  }
  toDOM(view: EditorView): HTMLElement {
    const table = document.createElement("table");
    table.className = "cm-full-table";
    table.contentEditable = "false";
    const width = Math.max(...this.model.rows.map((r) => r.length), 1);
    this.model.rows.forEach((row, r) => {
      const tr = document.createElement("tr");
      for (let c = 0; c < width; c++) {
        const cell = row[c];
        const td = document.createElement(r === 0 ? "th" : "td");
        const align = this.model.align[c];
        if (align) td.dataset.align = align;
        if (cell) {
          const box = document.createElement("span");
          box.className = "cm-full-cell";
          box.contentEditable = view.state.readOnly ? "false" : "plaintext-only";
          box.textContent = cell.text;
          box.dataset.row = String(r);
          box.dataset.col = String(c);
          const commit = () => {
            const value = box.textContent ?? "";
            // Look the cell up again: the document may have changed since this widget was drawn.
            const fresh = currentTable(view, this.model.from)?.rows[r]?.[c];
            if (!fresh || value === fresh.text) return;
            view.dispatch({
              changes: cellChange(fresh, value),
              annotations: isolateHistory.of("full"),
              userEvent: "input.table",
            });
          };
          box.addEventListener("blur", commit);
          box.addEventListener("keydown", (e) => {
            if (e.isComposing || e.keyCode === 229) return; // IME owns Enter/Tab while composing
            if (e.key === "Enter") {
              e.preventDefault();
              box.blur();
            }
          });
          td.appendChild(box);
        }
        tr.appendChild(td);
      }
      table.appendChild(tr);
    });
    return table;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

function currentTable(view: EditorView, near: number): TableModel | null {
  const v = view.state.field(fullField, false);
  return v?.tables.find((t) => t.from <= near && near <= t.to) ?? v?.tables[0] ?? null;
}

interface FullValue {
  deco: DecorationSet;
  atomic: RangeSet<Decoration>;
  tables: TableModel[];
}

const bulletDeco = Decoration.replace({ widget: new BulletWidget() });
const hideDeco = Decoration.replace({});
const atomicMark = Decoration.mark({});

function build(state: EditorState): FullValue {
  const tree = ensureSyntaxTree(state, state.doc.length, 200) ?? undefined;
  const text = state.doc.toString(); // "\n" line view: offsets equal editor positions
  const specs = computeFullPreview(text, tree);
  const out: Range<Decoration>[] = [];
  const tables: TableModel[] = [];
  const interactive = !state.readOnly;
  for (const s of specs) {
    if (s.type === "line") out.push(Decoration.line({ class: s.cls }).range(s.at));
    else if (s.type === "table") {
      tables.push(s.model);
      out.push(
        Decoration.replace({ widget: new TableWidget(s.model), block: true }).range(
          s.model.from,
          s.model.to,
        ),
      );
    } else if (s.to <= s.from) continue;
    else if (s.type === "hide") out.push(hideDeco.range(s.from, s.to));
    else if (s.type === "bullet") out.push(bulletDeco.range(s.from, s.to));
    else if (s.type === "task")
      out.push(
        Decoration.replace({ widget: new TaskWidget(s.checked, interactive) }).range(s.from, s.to),
      );
    else out.push(Decoration.mark({ class: s.cls }).range(s.from, s.to));
  }
  const atomic = new RangeSetBuilder<Decoration>();
  for (const r of atomicRanges(specs)) atomic.add(r.from, r.to, atomicMark);
  return { deco: Decoration.set(out, true), atomic: atomic.finish(), tables };
}

let ctxRef: Ctx = { composing: false };

const fullField = StateField.define<FullValue>({
  create: build,
  update(v, tr) {
    if (ctxRef.composing || tr.isUserEvent("input.type.compose")) {
      return { deco: v.deco.map(tr.changes), atomic: v.atomic.map(tr.changes), tables: v.tables };
    }
    if (!tr.docChanged && !tr.effects.some((e) => e.is(refreshFull))) return v;
    return build(tr.state);
  },
  provide: (f) => [
    EditorView.decorations.from(f, (v) => v.deco),
    EditorView.atomicRanges.of((view) => view.state.field(f).atomic),
  ],
});

/**
 * Caret side at the edge of a bold/italic/strike element: a caret that lands just after a hidden closing marker
 * moves inside it (typing continues the format), unless it arrived there from the inner side (ArrowRight at the
 * edge = leave the format). Selection-only transactions; never during a composition.
 */
const caretSide = EditorState.transactionFilter.of((tr) => {
  if (ctxRef.composing || tr.docChanged || !tr.selection) return tr;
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
  if (!tr.docChanged || !tr.isUserEvent("delete") || ctxRef.composing) return tr;
  const head = tr.newSelection.main.head;
  const text = tr.newDoc.toString();
  const r = emptyMarkAround(text, head);
  if (!r) return tr;
  return [tr, { changes: { from: r.from, to: r.to }, sequential: true }];
});

const fullKeymap = keymap.of([
  {
    key: "Backspace",
    run(view) {
      const sel = view.state.selection.main;
      if (!sel.empty || view.composing) return false;
      const change = backspaceBlockPrefix(view.state.doc.toString(), sel.head);
      if (!change) return false;
      view.dispatch({ changes: change, userEvent: "delete.prefix", scrollIntoView: true });
      return true;
    },
  },
]);

/** The full-mode extensions. One composition tracker per editor (module-level for this prototype). */
export function fullModeExtensions(): Extension[] {
  const ctx: Ctx = { composing: false };
  ctxRef = ctx;
  return [
    fullField,
    caretSide,
    emptyMarkCleanup,
    fullKeymap,
    EditorView.editorAttributes.of({ class: "cm-formatted cm-full" }),
    EditorView.domEventHandlers({
      compositionstart() {
        ctx.composing = true;
        return false;
      },
      compositionend(_e, view) {
        ctx.composing = false;
        setTimeout(() => view.dispatch({ effects: refreshFull.of(null) }), 0);
        return false;
      },
    }),
  ];
}
