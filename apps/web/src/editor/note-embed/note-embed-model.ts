// Note embeds `![[ID|text]]` (docs/FORMAT.md 6.6) in the editor document, DOM-free and unit-tested: where the block
// embeds are, and the minimal edits that turn a link into an embed and back, or write a new embed line. Positions are
// editor positions: offsets into the "\n" line view of the whole note (BOM + frontmatter + body).
import {
  findLinks,
  findNoteLinks,
  formatNoteLink,
  type NoteEmbed,
  type NoteLink,
} from "@postapad/core";
import type { FormatEdit, Sel } from "../formatting";
import { bodyStart, insertEmbedEdit } from "../embed/embed-model";
import { markdownBodyOf } from "../code-mode";
import { formatNoteEmbed, inTableRow, type LinkChoice } from "../links/link-edit";

/** A block note embed: its line, its parts and its exact source text. */
export interface NoteEmbedBlock {
  readonly id: string;
  readonly anchor: string | null;
  readonly text: string | null;
  /** The editor range of the line (without the line break). */
  readonly lineFrom: number;
  readonly lineTo: number;
  /** Position of the `!`. */
  readonly bang: number;
  /** The embed as written (from `!` to `]]`), used to show it. */
  readonly source: string;
}

/** The note embeds of a note in line-view form, with their positions in `view`. Not for a code note. */
function embedsOf(view: string): { e: NoteEmbed; from: number; to: number }[] {
  if (!view.includes("![[")) return [];
  const body = markdownBodyOf(view);
  if (body === "") return [];
  const base = view.length - body.length;
  return findLinks(body).noteEmbeds.map((e) => ({ e, from: base + e.from, to: base + e.to }));
}

/** The block note embeds of a note in line-view form, in document order. */
export function noteEmbedBlocks(view: string): NoteEmbedBlock[] {
  const out: NoteEmbedBlock[] = [];
  const start = bodyStart(view);
  for (const { e, from, to } of embedsOf(view)) {
    if (!e.block) continue;
    const lineFrom = Math.max(start, view.lastIndexOf("\n", from - 1) + 1);
    const nl = view.indexOf("\n", from);
    out.push({
      id: e.id,
      anchor: e.anchor,
      text: e.text,
      lineFrom,
      lineTo: nl === -1 ? view.length : nl,
      bang: from,
      source: view.slice(from, to),
    });
  }
  return out;
}

/** The edit that writes a note embed as a line of its own (like an attachment embed, FORMAT.md 6.5 "Writing"). */
export function insertNoteEmbedEdit(view: string, sel: Sel, choice: LinkChoice): FormatEdit {
  return insertEmbedEdit(view, sel, formatNoteEmbed(choice.id, choice.title));
}

/** What a toggle did, for the message shown after it. */
export interface ToggleResult {
  readonly edit: FormatEdit;
  /** The result is a note embed. */
  readonly toEmbed: boolean;
  /** The embed is alone on its line, so it shows the note; false = it only shows as a link. */
  readonly block: boolean;
}

const touches = (from: number, to: number, at: number): boolean => from <= at && at <= to;

/**
 * Turns the note link at the caret into a note embed (a `!` in front) or the note embed at the caret into a link
 * (the `!` removed). A title link is written as an id link first when `resolveTitle` names its note. Returns
 * `null` when the caret is in neither. Only the `!` (or the converted link) changes.
 */
export function toggleEmbedEdit(
  view: string,
  caret: number,
  resolveTitle?: (title: string) => string | null,
): ToggleResult | null {
  const embed = embedsOf(view).find((x) => touches(x.from, x.to, caret));
  if (embed) {
    const sel = caret > embed.from ? caret - 1 : caret;
    return {
      edit: { from: embed.from, to: embed.from + 1, insert: "", selFrom: sel, selTo: sel },
      toEmbed: false,
      block: false,
    };
  }
  if (!view.includes("[[")) return null;
  const body = markdownBodyOf(view);
  const base = view.length - body.length;
  const link: NoteLink | undefined = findNoteLinks(body)
    .map((l) => ({ ...l, from: base + l.from, to: base + l.to }))
    .find((l) => touches(l.from, l.to, caret));
  if (!link) return null;
  let insert = "!";
  let to = link.from;
  let grow = 1;
  if (link.target.kind === "title") {
    const id = resolveTitle?.(link.target.title) ?? null;
    if (id === null) return null;
    insert = `!${formatNoteLink(id, {
      text: link.text ?? link.target.title,
      anchor: link.anchor,
      table: inTableRow(view, link.from),
    })}`;
    to = link.to;
    grow = insert.length - (link.to - link.from);
  }
  const edit: FormatEdit = {
    from: link.from,
    to,
    insert,
    selFrom: caret + grow,
    selTo: caret + grow,
  };
  const after = view.slice(0, edit.from) + edit.insert + view.slice(edit.to);
  const made = noteEmbedBlocks(after).some((b) => b.bang === link.from);
  return { edit, toEmbed: true, block: made };
}
