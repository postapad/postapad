// Pure rewrites of note links (docs/FORMAT.md 6.3.3, 6.3.4), used by the explicit link commands only: updating the
// display text of links to a renamed note, and turning a title link into an id link. Nothing here runs on load, save
// or rename. DOM-free (unit-tested).
import { findNoteLinks, formatNoteLink, type NoteLink } from "@postapad/core";
import { markdownBodyOf } from "../code-mode";
import type { FormatEdit } from "../formatting";
import { inTableRow } from "./link-edit";
import { textOffset } from "./link-chips";

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
export const isUlid = (s: string): boolean => ULID.test(s);

const same = (a: string, b: string): boolean => a.normalize("NFC") === b.normalize("NFC");

/** The note links of a text (its body; none in a code note) with their offsets in `text`. */
export function linksOf(text: string): Array<NoteLink & { table: boolean }> {
  if (!text.includes("[[")) return [];
  const body = markdownBodyOf(text);
  const start = text.length - body.length;
  return findNoteLinks(body).map((l) => ({
    ...l,
    from: start + l.from,
    to: start + l.to,
    table: inTableRow(text, start + l.from),
  }));
}

/** `title` as it is written between the separator and `]]` of a link (escaped; `|` as `\|` in a table row). */
function escapedText(id: string, title: string, table: boolean): string {
  const written = formatNoteLink(id, { text: title, table });
  const sep = table ? "\\|" : "|";
  const at = written.indexOf(sep);
  return at < 0 ? "" : written.slice(at + sep.length, -2);
}

/**
 * Rewrites the text of the id links to `id` whose text is one of `olds` (compared after NFC) to `title`. Only that
 * text changes; the rest of the note and of each link stays byte for byte. Returns the new text and the count.
 */
export function rewriteLinkTexts(
  text: string,
  id: string,
  olds: ReadonlySet<string>,
  title: string,
): { text: string; count: number } {
  if (title === "") return { text, count: 0 };
  const key = id.toUpperCase();
  const oldKeys = new Set([...olds].map((o) => o.normalize("NFC")));
  let out = text;
  let count = 0;
  const links = linksOf(text);
  for (let i = links.length - 1; i >= 0; i--) {
    const l = links[i]!;
    if (l.target.kind !== "id" || l.target.id.toUpperCase() !== key || l.text === null) continue;
    if (!oldKeys.has(l.text.normalize("NFC")) || same(l.text, title)) continue;
    const raw = text.slice(l.from, l.to);
    const off = textOffset(raw, l.table);
    if (off < 0) continue;
    out = out.slice(0, l.from + off) + escapedText(key, title, l.table) + out.slice(l.to - 2);
    // `out` before l.from + off is unchanged, so earlier offsets still hold (links are replaced last to first).
    count++;
  }
  return { text: out, count };
}

/** A title link of a text. */
export interface TitleLink {
  from: number;
  to: number;
  /** The target as written. */
  title: string;
  anchor: string | null;
  text: string | null;
  table: boolean;
}

/** The title links (`[[title]]`, `[[title|text]]`) of a text, in order. */
export function titleLinksIn(text: string): TitleLink[] {
  const out: TitleLink[] = [];
  for (const l of linksOf(text))
    if (l.target.kind === "title")
      out.push({
        from: l.from,
        to: l.to,
        title: l.target.title,
        anchor: l.anchor,
        text: l.text,
        table: l.table,
      });
  return out;
}

/** The id link a title link becomes: same anchor, and the text it showed (the title when it had none). */
export function idLinkFor(link: TitleLink, id: string): string {
  return formatNoteLink(id, {
    text: link.text ?? link.title,
    anchor: link.anchor,
    table: link.table,
  });
}

/**
 * One edit that turns the given title links into id links (`id` of each), as a single change from the first link to
 * the last so it is one undo step. The caret stays where it was in the text around the links; one inside a link
 * goes after the converted link.
 */
export function convertEdit(
  text: string,
  items: ReadonlyArray<{ link: TitleLink; id: string }>,
  caret: number,
): FormatEdit | null {
  if (items.length === 0) return null;
  const sorted = [...items].sort((a, b) => a.link.from - b.link.from);
  const first = sorted[0]!.link.from;
  const last = sorted[sorted.length - 1]!.link.to;
  let insert = "";
  let at = first;
  let moved = caret < first ? caret : -1;
  for (const { link, id } of sorted) {
    if (caret >= at && caret < link.from) moved = first + insert.length + (caret - at);
    insert += text.slice(at, link.from);
    if (caret === link.from) moved = first + insert.length;
    const next = idLinkFor(link, id);
    insert += next;
    if (caret > link.from && caret <= link.to) moved = first + insert.length;
    at = link.to;
  }
  if (caret > last) moved = caret + insert.length - (last - first);
  return { from: first, to: last, insert, selFrom: moved, selTo: moved };
}
