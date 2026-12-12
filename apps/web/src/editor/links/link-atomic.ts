// Deleting next to a drawn note link (full mode). The `[[ID|` and `]]` of a link with text are hidden, so a deletion
// must never take one of them without the link: it stops at the boundary of the hidden part. A deletion that covers
// the whole link removes the whole link; one that removes all of the link's text removes the link too (an empty
// `[[ID|]]` would read as a bare id link). Pure and DOM-free (unit-tested); the editor wires it as a transaction
// filter (full/edit-rules-extension.ts).
import { findNoteLinks } from "@postapad/core";
import type { Span, TextChange } from "../full/edit-rules";
import { isTableRow, textOffset } from "./link-chips";

export interface Drawn {
  from: number;
  to: number;
  textFrom: number;
  textTo: number;
}

/** The links of `text` between `from` and `to` (whole lines) whose opening and closing parts are hidden. */
export function drawnLinks(
  text: string,
  from: number,
  to: number,
  hidden: (r: Span) => boolean,
): Drawn[] {
  const ls = text.lastIndexOf("\n", from - 1) + 1;
  const le = text.indexOf("\n", to);
  const chunk = text.slice(ls, le < 0 ? text.length : le);
  if (!chunk.includes("[[")) return [];
  const out: Drawn[] = [];
  for (const l of findNoteLinks(chunk)) {
    if (l.text === null) continue;
    const a = ls + l.from;
    const b = ls + l.to;
    if (a >= to || b <= from) continue;
    const off = textOffset(text.slice(a, b), isTableRow(text, a));
    if (off < 0 || b - 2 <= a + off) continue;
    const d = { from: a, to: b, textFrom: a + off, textTo: b - 2 };
    if (hidden({ from: d.from, to: d.textFrom }) && hidden({ from: d.textTo, to: d.to }))
      out.push(d);
  }
  return out;
}

/**
 * The changes of a user edit with every hidden link part kept: `null` when nothing needs to change. Deleted text
 * that covers a link's hidden part but not the whole link is cut around the part; text typed over such a selection
 * goes where the first kept piece starts (after a kept opening part).
 */
export function clipLinkDeletions(
  text: string,
  changes: readonly TextChange[],
  hidden: (r: Span) => boolean,
): TextChange[] | null {
  let touched = false;
  const out: TextChange[] = [];
  for (const c of changes) {
    if (c.to <= c.from || !text.includes("[[")) {
      out.push(c);
      continue;
    }
    let { from, to } = c;
    let links = drawnLinks(text, from, to, hidden);
    // Removing all of a link's text removes the link.
    if (c.insert === "")
      for (let again = true; again;) {
        again = false;
        for (const l of links) {
          const whole = from <= l.from && to >= l.to;
          if (!whole && from <= l.textFrom && to >= l.textTo) {
            from = Math.min(from, l.from);
            to = Math.max(to, l.to);
            again = true;
          }
        }
        if (again) links = drawnLinks(text, from, to, hidden);
      }
    let pieces: Span[] = [{ from, to }];
    for (const l of links) {
      if (from <= l.from && to >= l.to) continue; // the whole link goes
      for (const part of [
        { from: l.from, to: l.textFrom },
        { from: l.textTo, to: l.to },
      ]) {
        const next: Span[] = [];
        for (const p of pieces) {
          if (p.to <= part.from || p.from >= part.to) next.push(p);
          else {
            if (p.from < part.from) next.push({ from: p.from, to: part.from });
            if (p.to > part.to) next.push({ from: part.to, to: p.to });
          }
        }
        pieces = next;
      }
    }
    const same = pieces.length === 1 && pieces[0]!.from === c.from && pieces[0]!.to === c.to;
    if (same) {
      out.push(c);
      continue;
    }
    touched = true;
    pieces.forEach((p, i) => out.push({ from: p.from, to: p.to, insert: i === 0 ? c.insert : "" }));
    if (pieces.length === 0 && c.insert !== "") {
      // Everything stayed: the typed text goes after the hidden part the selection started in.
      const start = links.find((l) => c.from < l.textFrom && c.to > l.from);
      const at = start && c.from >= start.from ? start.textFrom : c.from;
      out.push({ from: at, to: at, insert: c.insert });
    }
  }
  if (!touched) return null;
  out.sort((x, y) => x.from - y.from || x.to - y.to);
  for (let i = 1; i < out.length; i++) if (out[i]!.from < out[i - 1]!.to) return null;
  return out;
}
