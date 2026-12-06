// Pure edits that write note links (docs/FORMAT.md 6.3.3): DOM-free, unit-tested. They work on the editor's line
// view ("\n" between lines, offsets equal editor positions) like the formatting commands, so every editor applies the
// same bytes; the editor maps line breaks back to the note's own endings.
import { formatNoteLink, formatQuote } from "@postapad/core";
import type { FormatEdit, Sel } from "../formatting";
import { splitForEditor } from "../note-split";

/** A note a link can point at. */
export interface LinkChoice {
  /** The note's id (ULID). */
  id: string;
  /** What the list shows (a placeholder for an untitled note). */
  label: string;
  /** The display title a link gets as text; null for an untitled note (the link is then `[[ID]]`). */
  title: string | null;
  /** The user asked to show the note inline (a note embed, FORMAT.md 6.6) instead of linking it. */
  embed?: boolean;
  /** Autocomplete only: no note has this title yet; picking makes it (`title` is the new note's title). */
  create?: boolean;
}

const lineAt = (text: string, pos: number): { from: number; text: string } => {
  const from = text.lastIndexOf("\n", pos - 1) + 1;
  const end = text.indexOf("\n", pos);
  return { from, text: text.slice(from, end < 0 ? text.length : end) };
};

/** The line holding `pos` is a row of a GFM table (a pipe starts it): `|` in a link must then be written `\|`. */
export const inTableRow = (text: string, pos: number): boolean =>
  /^ {0,3}\|/.test(lineAt(text, pos).text);

/** The link text for a selection: the selected words when they sit on one line, else the target's title. */
function selectedText(text: string, sel: Sel): string | null {
  const s = text.slice(sel.from, sel.to).trim();
  return s === "" || /[\r\n\u0085\u2028\u2029]/.test(s) ? null : s;
}

/**
 * Insert a link to `choice` at the caret, or over the selection (the selected words become the link's text, so
 * "see the plan" turns into a link in place). `replace` widens the replaced range (the `[[query` typed for
 * autocomplete). The caret ends after the link.
 */
export function insertLinkEdit(
  text: string,
  sel: Sel,
  choice: LinkChoice,
  replace?: Sel,
): FormatEdit {
  const range = replace ?? sel;
  const label = replace ? null : selectedText(text, sel);
  const link = formatNoteLink(choice.id, {
    text: label ?? choice.title,
    table: inTableRow(text, range.from),
  });
  const at = range.from + link.length;
  return { from: range.from, to: range.to, insert: link, selFrom: at, selTo: at };
}

/** A note embed `![[ID|title]]` (FORMAT.md 6.6): a link with a `!` in front. */
export function formatNoteEmbed(id: string, title: string | null): string {
  return `!${formatNoteLink(id, { text: title })}`;
}

/** The edit that links `choice` where a note was dropped (`pos`), never inside the frontmatter block. */
export function dropLinkEdit(text: string, pos: number, choice: LinkChoice): FormatEdit {
  const at = Math.max(pos, splitForEditor(text).prefix.length);
  return insertLinkEdit(text, { from: at, to: at }, choice);
}

/**
 * The text of a note that quotes `quoted` from the note `id` (6.3.2): the quote, a blank line, then the empty place
 * for the comment. Never touches the quoted note.
 */
export function quoteNoteBody(id: string, title: string | null, quoted: string): string {
  return `${formatQuote(id, title, quoted, "\n")}\n`;
}
