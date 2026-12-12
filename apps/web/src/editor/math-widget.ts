// The editor side of math (FORMAT.md 6.10): a widget that replaces a `$...$` / `$$...$$` span or a `$$` block with
// the drawn formula (the formula is drawn by math/typeset.ts, a lazy chunk), and the "revealed" range of Document
// view, where a click shows the source of one formula for editing. The text is never changed: a widget only covers it.
// Built with createElement and textContent only; KaTeX adds its own nodes through the DOM API.
import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { typesetMath } from "../math/typeset";

export interface MathRange {
  from: number;
  to: number;
}

/** Show the source of the formula in this range until the caret leaves it (null = none). Document view only. */
export const revealMathEffect = StateEffect.define<MathRange | null>();

const within = (r: MathRange, head: number): boolean => head >= r.from && head <= r.to;

/** The formula whose source Document view shows right now. */
export const mathRevealField = StateField.define<MathRange | null>({
  create: () => null,
  update(v, tr) {
    for (const e of tr.effects) if (e.is(revealMathEffect)) v = e.value;
    if (v && tr.docChanged) {
      const from = tr.changes.mapPos(v.from, -1);
      const to = tr.changes.mapPos(v.to, 1);
      v = to >= from ? { from, to } : null;
    }
    // Revealed while the caret is on it or at an edge; moving away draws the formula again.
    if (v && tr.selection && !tr.effects.some((e) => e.is(revealMathEffect))) {
      const head = tr.newSelection.main;
      if (!within(v, head.from) || !within(v, head.to)) v = null;
    }
    return v;
  },
});

/** Whether the selection change in `tr` ends the reveal of `range` (for fields that rebuild on it). */
export function leavesReveal(range: MathRange | null, head: { from: number; to: number }): boolean {
  return range !== null && (!within(range, head.from) || !within(range, head.to));
}

export class MathWidget extends WidgetType {
  constructor(
    readonly tex: string,
    readonly source: string,
    readonly display: boolean,
    readonly block: boolean,
  ) {
    super();
  }
  override eq(o: WidgetType): boolean {
    return (
      o instanceof MathWidget &&
      o.tex === this.tex &&
      o.source === this.source &&
      o.display === this.display &&
      o.block === this.block
    );
  }
  toDOM(view: EditorView): HTMLElement {
    const el: HTMLElement = document.createElement(this.block ? "div" : "span");
    el.className = `cm-math${this.display ? " cm-math-display" : ""}${this.block ? " cm-math-block" : ""}`;
    el.setAttribute("data-math", this.display ? "display" : "inline");
    el.setAttribute("data-tex", this.tex);
    el.textContent = this.source; // shown until the formula is drawn
    el.addEventListener("mousedown", (e: MouseEvent) => {
      if (e.button !== 0 || view.state.readOnly) return;
      e.preventDefault();
      view.focus();
      const from = view.posAtDOM(el);
      const to = from + this.source.length;
      view.dispatch({
        selection: { anchor: to },
        effects: revealMathEffect.of({ from, to }),
        userEvent: "select.pointer",
      });
    });
    typesetMath(el, () => view.requestMeasure());
    return el;
  }
  override ignoreEvent(): boolean {
    return true;
  }
}

const decos = new Map<string, Decoration>();
/** The replace decoration for a math span (cached per formula, so unchanged widgets are reused). */
export function mathDeco(
  tex: string,
  source: string,
  display: boolean,
  block: boolean,
): Decoration {
  const key = `${display ? "d" : "i"}${block ? "b" : "l"}${source}`;
  let d = decos.get(key);
  if (!d) {
    if (decos.size > 500) decos.clear();
    decos.set(
      key,
      (d = Decoration.replace({ widget: new MathWidget(tex, source, display, block), block })),
    );
  }
  return d;
}
