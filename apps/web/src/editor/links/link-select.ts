// A mouse selection across a drawn note-link chip (Formatted and Full modes). The chip's `[[ID|` and `]]` are hidden,
// so the edge of a drag or Shift+click that sits on a chip edge can fall on either side of a hidden part. The
// selection is put on the side that matches what the user sees: a selection that covers all of the chip's text
// takes the whole link (exactly the link: the chip selected as an object, which copies and cuts as the link); one
// that covers none of it leaves the hidden part out. Only the selection changes, never the text. Pure and DOM-free
// (unit-tested); the extension below applies it to pointer selections only.
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import type { DecorationSet } from "@codemirror/view";
import type { Span } from "../full/edit-rules";
import { viewText } from "../doc-text";
import { drawnLinks } from "./link-atomic";

/**
 * The range [from, to) with every drawn link it meets snapped as described above; `hidden` tells whether a span is
 * hidden from view. An empty range is returned as is.
 */
export function snapLinkSelection(
  text: string,
  from: number,
  to: number,
  hidden: (r: Span) => boolean,
): Span {
  if (to <= from || !text.includes("[[")) return { from, to };
  let a = from;
  let b = to;
  for (const l of drawnLinks(text, from, to, hidden)) {
    if (a <= l.textFrom && b >= l.textTo) {
      // All of the chip's text: the whole link.
      a = Math.min(a, l.from);
      b = Math.max(b, l.to);
    } else if (a < l.from && b <= l.textFrom)
      b = l.from; // only its hidden opening
    else if (b > l.to && a >= l.textTo) a = l.to; // only its hidden closing
  }
  return a < b ? { from: a, to: b } : { from, to };
}

/** The ranges an editor's decorations hide or replace by an inline widget, between `from` and `to`. */
export function replacedSpans(deco: DecorationSet | undefined, from: number, to: number): Span[] {
  const out: Span[] = [];
  deco?.between(from, to, (f, t, d) => {
    if (d.point && t > f && (d.spec as { block?: boolean }).block !== true)
      out.push({ from: f, to: t });
  });
  return out;
}

/**
 * Pointer selections snapped at drawn link chips: `select.pointer` ones, and any selection change while `selecting`
 * (the mouse button is down; the browser's own selection change can come without the user event). `decorations`
 * gives the decorations that draw the chips in `state` (the live preview's, or full mode's). Nothing runs during an
 * IME composition.
 */
export function linkSelectionSnap(
  decorations: (state: EditorState) => DecorationSet | undefined,
  composing: () => boolean,
  selecting: () => boolean,
): Extension {
  return EditorState.transactionFilter.of((tr) => {
    if (!tr.selection || tr.docChanged || composing()) return tr;
    if (!tr.isUserEvent("select.pointer") && !selecting()) return tr;
    const sel = tr.newSelection;
    if (sel.ranges.every((r) => r.empty)) return tr;
    const state = tr.startState;
    const text = viewText(state);
    if (!text.includes("[[")) return tr;
    const deco = decorations(state);
    const hidden = (r: Span) =>
      replacedSpans(deco, r.from, r.to).some((h) => h.from <= r.from && h.to >= r.to);
    const ranges = sel.ranges.map((r) => {
      const s = snapLinkSelection(text, r.from, r.to, hidden);
      if (s.from === r.from && s.to === r.to) return r;
      return r.anchor <= r.head
        ? EditorSelection.range(s.from, s.to)
        : EditorSelection.range(s.to, s.from);
    });
    if (ranges.every((r, i) => r === sel.ranges[i])) return tr;
    return [tr, { selection: EditorSelection.create(ranges, sel.mainIndex), sequential: true }];
  });
}
