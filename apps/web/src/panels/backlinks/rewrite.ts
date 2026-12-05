// Rewriting a title link to an id link, as one editor edit. Pure and DOM-free: the panel computes the
// edit on the text the editor holds right now and only the user's explicit click applies it.
import { findLinks, formatNoteLink, type NoteLink } from "@postapad/core";
import { toLineView } from "../../editor/doc-text";
import type { FormatEdit } from "../../editor/formatting";
import { splitForEditor } from "../../editor/note-split";

const sameTarget = (a: NoteLink, b: NoteLink): boolean =>
  a.target.kind === "title" &&
  b.target.kind === "title" &&
  a.target.title === b.target.title &&
  a.anchor === b.anchor &&
  a.text === b.text;

/**
 * The edit that turns the title link `shown` (as the panel lists it) into `[[ID#anchor|text]]` for the
 * note `id`, on `docText` (the whole note as the editor holds it). The visible text of the link stays: a
 * link without display text keeps the title it showed. The link is looked up again in `docText`: the one
 * at the same place, else the only one that reads the same; `null` when it is gone or not unique.
 * Offsets are in the editor's line view (a line break counts as one).
 */
export function planIdRewrite(docText: string, shown: NoteLink, id: string): FormatEdit | null {
  if (shown.target.kind !== "title") return null;
  const { prefix, body } = splitForEditor(docText);
  const same = findLinks(body).notes.filter((l) => sameTarget(l, shown));
  const link =
    same.find((l) => l.from === shown.from && l.to === shown.to) ??
    (same.length === 1 ? same[0] : undefined);
  if (!link || link.target.kind !== "title") return null;
  const lineStart =
    Math.max(body.lastIndexOf("\n", link.from - 1), body.lastIndexOf("\r", link.from - 1)) + 1;
  const table = body.slice(lineStart, link.from).trimStart().startsWith("|");
  let insert: string;
  try {
    insert = formatNoteLink(id, {
      text: link.text ?? link.target.title,
      anchor: link.anchor,
      table,
    });
  } catch {
    return null;
  }
  const from = toLineView(prefix + body.slice(0, link.from)).length;
  const to = toLineView(prefix + body.slice(0, link.to)).length;
  return { from, to, insert, selFrom: from + insert.length, selTo: from + insert.length };
}
