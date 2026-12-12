// An inner editor showing one section of a note (an embed `![[ID#Heading]]`, docs/FORMAT.md 6.6): everything outside
// the section is hidden and locked. The section is found again from the text after every change (the section rule of
// core `noteSectionRange`), so typing a heading of the same level inside it ends the section there.
// The document text is never changed by hiding. User edits that touch the text outside the section, or that would
// remove the section's heading, are dropped whole (an IME composition included: rewriting it would desynchronise the
// DOM). Edits without a user event (the note's binding loading or adopting stored text) always pass.
// IME: the hidden blocks are only mapped while a composition runs; the editor's refresh after compositionend redraws.
import { noteSectionRange } from "@postapad/core";
import {
  EditorSelection,
  EditorState,
  StateField,
  Transaction,
  type Extension,
} from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { refreshEffect, type PreviewCtx } from "../cm-extensions";
import { viewText } from "../doc-text";

/** The editable part (positions in the editor's line view): [from, to], insertions at `to` included. */
export interface SectionBounds {
  readonly from: number;
  readonly to: number;
}

/**
 * The editable range of `anchor`'s section in `text` (the editor's line view), whose body starts at `bodyStart`, or
 * null when the heading is not there. `to` is the end of the section's last line: the line break before the next
 * heading stays outside, so typing at the end of the section never joins the hidden heading.
 */
export function sectionBounds(
  text: string,
  bodyStart: number,
  anchor: string,
): SectionBounds | null {
  const r = noteSectionRange(text.slice(bodyStart), anchor);
  if (r === null) return null;
  const from = bodyStart + r.from;
  let to = bodyStart + r.to;
  if (to < text.length && to > from && text.charCodeAt(to - 1) === 10) to--;
  return { from, to };
}

/** Whether a change [fromA, toA] (start document positions) stays inside `b`. */
const inside = (b: SectionBounds, fromA: number, toA: number): boolean =>
  fromA >= b.from && toA <= b.to;

function clampSelection(sel: EditorSelection, b: SectionBounds): EditorSelection | null {
  const clamp = (p: number) => Math.min(Math.max(p, b.from), b.to);
  if (sel.ranges.every((r) => clamp(r.anchor) === r.anchor && clamp(r.head) === r.head))
    return null;
  return EditorSelection.create(
    sel.ranges.map((r) => EditorSelection.range(clamp(r.anchor), clamp(r.head))),
    sel.mainIndex,
  );
}

/**
 * The filter decision for one transaction (pure, exported for tests): "drop" removes it, a selection replaces the
 * transaction's selection, null keeps it as it is.
 */
export function sectionFilter(
  tr: Transaction,
  bounds: (state: EditorState) => SectionBounds | null,
): "drop" | EditorSelection | null {
  const user = tr.annotation(Transaction.userEvent) !== undefined;
  const before = bounds(tr.startState);
  if (tr.docChanged && user) {
    if (before === null) return "drop";
    let out = false as boolean;
    tr.changes.iterChangedRanges((fromA, toA) => {
      if (!inside(before, fromA, toA)) out = true;
    });
    if (out) return "drop";
  }
  if (!tr.docChanged && !tr.selection) return null;
  const after = tr.docChanged ? bounds(tr.state) : before;
  if (after === null) return tr.docChanged && user ? "drop" : null; // the heading must stay
  return clampSelection(tr.newSelection, after);
}

const hide = Decoration.replace({ block: true });

function hiddenOf(text: string, b: SectionBounds | null): DecorationSet {
  if (text.length === 0) return Decoration.none;
  if (b === null) return Decoration.set([hide.range(0, text.length)]);
  const out = [];
  // Lines before the heading (the frontmatter included), without the line break that ends them.
  if (b.from > 0) out.push(hide.range(0, b.from - 1));
  // From the next heading's line to the end.
  if (b.to < text.length) out.push(hide.range(b.to + 1, text.length));
  return Decoration.set(out);
}

/**
 * Shows only `anchor`'s section. `bodyStart` is the end of the editor's locked prefix (frontmatter) right now.
 * `ctx` is the editor's composition flag.
 */
export function sectionExtension(
  ctx: PreviewCtx,
  anchor: string,
  bodyStart: () => number,
): Extension {
  const bounds = (state: EditorState) => sectionBounds(viewText(state), bodyStart(), anchor);
  const field = StateField.define<DecorationSet>({
    create: (state) => hiddenOf(viewText(state), bounds(state)),
    update(deco, tr) {
      const force = tr.effects.some((e) => e.is(refreshEffect));
      if (ctx.composing || tr.isUserEvent("input.type.compose"))
        return tr.docChanged ? deco.map(tr.changes) : deco;
      if (!tr.docChanged && !force) return deco;
      return hiddenOf(viewText(tr.state), bounds(tr.state));
    },
    provide: (f) => [
      EditorView.decorations.from(f),
      EditorView.atomicRanges.of((view) => view.state.field(f)),
    ],
  });
  return [
    field,
    EditorState.transactionFilter.of((tr) => {
      const d = sectionFilter(tr, bounds);
      if (d === null) return tr;
      if (d === "drop") return [];
      return [tr, { selection: d, sequential: true }];
    }),
  ];
}
