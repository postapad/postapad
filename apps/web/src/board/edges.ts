// Edges of the sticky board are derived, never stored: an edge is a note link from one sticker's note to another
// sticker's note (FORMAT.md 6.3). This module is pure and DOM-free: it finds the edges, draws their ends on the
// sticker borders, and computes the text of a note with a link appended (connect) or links removed (disconnect).
// The caller does the reading and writing of notes.
import { findNoteLinks, formatNoteLink, type NoteLink, type NoteLinkTarget } from "@postapad/core";
import { joinNote, splitForEditor } from "../editor/note-split";

/** A link as written in a note body: its range in the body and its exact text. */
export interface EdgeLink {
  from: number;
  to: number;
  raw: string;
}

export interface Edge {
  /** `source>target`: stable for the same pair of notes. */
  id: string;
  source: string;
  target: string;
  links: EdgeLink[];
}

/** What a sticker's note holds: its body and the note links found in it. */
export interface LinkedNote {
  body: string;
  links: readonly NoteLink[];
}

/** The id of the note a link points at, or null (missing, in the trash, ambiguous). */
export type ResolveTarget = (target: NoteLinkTarget) => string | null;

const edgeLink = (body: string, l: NoteLink): EdgeLink => ({
  from: l.from,
  to: l.to,
  raw: body.slice(l.from, l.to),
});

/**
 * The note links of `body` that point at `targetId`. A quote of a note (`> [[...]]`) is a copy of the other
 * note, not a connection, and is left out: removing only its link text would break the quote.
 */
export function linksTo(
  body: string,
  links: readonly NoteLink[],
  targetId: string,
  resolve: ResolveTarget,
): EdgeLink[] {
  return links
    .filter((l) => !l.quote && resolve(l.target) === targetId)
    .map((l) => edgeLink(body, l));
}

/** The edges between the notes on the board: links whose both ends are stickers (never a note to itself). */
export function deriveEdges(
  notes: ReadonlyMap<string, LinkedNote>,
  onBoard: ReadonlySet<string>,
  resolve: ResolveTarget,
): Edge[] {
  const out: Edge[] = [];
  for (const [source, note] of notes) {
    if (!onBoard.has(source)) continue;
    const byTarget = new Map<string, EdgeLink[]>();
    for (const l of note.links) {
      if (l.quote) continue;
      const target = resolve(l.target);
      if (target === null || target === source || !onBoard.has(target)) continue;
      const list = byTarget.get(target) ?? [];
      list.push(edgeLink(note.body, l));
      byTarget.set(target, list);
    }
    for (const [target, links] of byTarget)
      out.push({ id: `${source}>${target}`, source, target, links });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Segment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Where the ray from the center of `r` towards (dx, dy) leaves it. */
function exit(r: Rect, dx: number, dy: number): { x: number; y: number } {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const tx = dx === 0 ? Infinity : r.w / 2 / Math.abs(dx);
  const ty = dy === 0 ? Infinity : r.h / 2 / Math.abs(dy);
  const t = Math.min(tx, ty);
  return Number.isFinite(t) ? { x: cx + dx * t, y: cy + dy * t } : { x: cx, y: cy };
}

/**
 * The line of an edge from sticker `a` to sticker `b`, between their borders. `shift` moves it sideways (so two
 * opposite edges between the same stickers do not lie on each other). Overlapping stickers give a point.
 */
export function edgeSegment(a: Rect, b: Rect, shift = 0): Segment {
  const dx = b.x + b.w / 2 - (a.x + a.w / 2);
  const dy = b.y + b.h / 2 - (a.y + a.h / 2);
  const len = Math.hypot(dx, dy);
  const nx = len === 0 ? 0 : (-dy / len) * shift;
  const ny = len === 0 ? 0 : (dx / len) * shift;
  const p = exit(a, dx, dy);
  const q = exit(b, -dx, -dy);
  return { x1: p.x + nx, y1: p.y + ny, x2: q.x + nx, y2: q.y + ny };
}

/** The point at (x, y) on a rect's border facing (tx, ty): where a drag from a sticker starts. */
export const borderToward = (r: Rect, tx: number, ty: number): { x: number; y: number } =>
  exit(r, tx - (r.x + r.w / 2), ty - (r.y + r.h / 2));

const FIRST_EOL = /\r\n|\r|\n/;

/**
 * `text` with `link` on a new last line (the note's own line ending; a blank line first after a table row, so
 * the link does not become a table cell). Null when the link would not be read as a note link there (the note
 * ends inside an unclosed code fence).
 */
export function appendNoteLink(text: string, link: string): string | null {
  const { prefix, body } = splitForEditor(text);
  const eol = FIRST_EOL.exec(text)?.[0] ?? "\n";
  const lastLine =
    body
      .replace(/(\r\n|\r|\n)+$/, "")
      .split(/\r\n|\r|\n/)
      .pop() ?? "";
  const endsLine = body === "" || /[\r\n]$/.test(body);
  const gap = lastLine.trimStart().startsWith("|") ? eol : "";
  const added =
    body === "" ? link + eol : endsLine ? body + gap + link + eol : body + eol + gap + link;
  const at = added.lastIndexOf(link);
  const ok = findNoteLinks(added).some(
    (l) => l.from === at && l.to === at + link.length && !l.quote,
  );
  return ok ? joinNote(prefix, added) : null;
}

/**
 * `text` without the links at `links` (ranges in its body). A link alone on its line takes the line with it;
 * otherwise only the link goes, and a space is not left doubled.
 */
export function removeNoteLinks(
  text: string,
  links: readonly { from: number; to: number }[],
): string {
  const { prefix, body } = splitForEditor(text);
  let out = body;
  for (const l of [...links].sort((a, b) => b.from - a.from)) {
    const ls = Math.max(out.lastIndexOf("\n", l.from - 1), out.lastIndexOf("\r", l.from - 1)) + 1;
    const m = /\r\n|\r|\n/.exec(out.slice(l.to));
    const le = m ? l.to + m.index : out.length;
    const eolLen = m ? m[0].length : 0;
    if ((out.slice(ls, l.from) + out.slice(l.to, le)).trim() === "") {
      out = out.slice(0, ls) + out.slice(le + eolLen);
      continue;
    }
    const to = out[l.from - 1] === " " && out[l.to] === " " ? l.to + 1 : l.to;
    out = out.slice(0, l.from) + out.slice(to);
  }
  return joinNote(prefix, out);
}

/** The link text for a connection to `targetId`, as Postapad writes it (id link with the title as text). */
export const connectionLink = (targetId: string, title: string): string =>
  formatNoteLink(targetId, { text: title });
