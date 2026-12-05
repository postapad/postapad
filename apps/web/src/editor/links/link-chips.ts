// Link chips (docs/FORMAT.md 6.3): `[[ID|text]]` is drawn as its text, in a chip coloured by what the link points at
// (a note, a note in the Trash, nothing, several notes). Only decorations are produced: the stored text never
// changes. Pure and DOM-free (unit-tested).
//
//   * The `[[ID|` part and the `]]` are hidden; the text stays editable in place.
//   * Semi mode: a link a selection touches shows its markers (still coloured). Full mode and an unfocused editor
//     pass no selection, so every link is drawn as a chip.
//   * A link with no text (`[[ID]]`, `[[title]]`) or an empty one is never hidden: it would vanish from view. An id
//     link with no text is drawn as the target's current title when the resolver knows it (display only).
import { findNoteLinks, parseNote, type NoteLink } from "@postapad/core";
import type { InlineSpec, SelRange } from "../live-preview";
import type { LinkResolver } from "./link-resolver";

export const NOTE_LINK_CLASS = "cm-md-notelink";
export const NOTE_LINK_RAW_CLASS = "cm-md-notelink-raw";

/**
 * Offset, inside the link's source text, where its display text starts (just after the separator), or -1 when the
 * link has no separator. The separator is the first `|` that is not backslash-escaped; in a table row the
 * escaped `\|` is the separator, as GFM reads it first (6.3.1).
 */
export function textOffset(raw: string, tableRow: boolean): number {
  for (let i = 2; i < raw.length - 2; i++) {
    const c = raw.charAt(i);
    if (c === "\\") {
      if (tableRow && raw.charAt(i + 1) === "|") return i + 2;
      i++;
    } else if (c === "|") return i + 1;
  }
  return -1;
}

export const isTableRow = (text: string, at: number): boolean => {
  const start = text.lastIndexOf("\n", at - 1) + 1;
  return /^ {0,3}\|/.test(text.slice(start, start + 8));
};

const touches = (s: SelRange, from: number, to: number) => s.from <= to && s.to >= from;

/** Chip decorations for every note link of the body of `text`. Nothing when `resolve` is absent. */
export function pushNoteLinks(
  out: InlineSpec[],
  text: string,
  selections: readonly SelRange[],
  resolve: LinkResolver | undefined,
): void {
  if (!resolve || !text.includes("[[")) return;
  const body = parseNote(text).source.body;
  const start = text.length - body.length;
  for (const link of findNoteLinks(body)) chip(out, text, start, link, selections, resolve);
}

function chip(
  out: InlineSpec[],
  text: string,
  start: number,
  link: NoteLink,
  selections: readonly SelRange[],
  resolve: LinkResolver,
): void {
  const from = start + link.from;
  const to = start + link.to;
  const state = resolve(link.target);
  const base = `${NOTE_LINK_CLASS} ${NOTE_LINK_CLASS}-${state}`;
  // A selection of exactly the whole link is the chip selected as an object: it stays drawn as a chip.
  const selected = selections.some((s) => s.from === from && s.to === to);
  const touched = !selected && selections.some((s) => touches(s, from, to));
  const title =
    link.text === null && link.target.kind === "id" && !touched
      ? resolve.title?.(link.target)
      : null;
  if (title) {
    out.push({ type: "chiptext", from, to, text: title, cls: base });
    return;
  }
  const textAt = link.text === null ? -1 : textOffset(text.slice(from, to), isTableRow(text, from));
  const textFrom = textAt < 0 ? -1 : from + textAt;
  const textTo = to - 2;
  if (textFrom < 0 || textTo <= textFrom || touched) {
    out.push({ type: "mark", from, to, cls: `${base} ${NOTE_LINK_RAW_CLASS}` });
    return;
  }
  out.push({ type: "hide", from, to: textFrom });
  out.push({ type: "mark", from: textFrom, to: textTo, cls: base });
  out.push({ type: "hide", from: textTo, to });
}
