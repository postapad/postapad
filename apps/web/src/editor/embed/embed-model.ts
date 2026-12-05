// Embeds in the editor document (docs/FORMAT.md §6.5), DOM-free: where the block embeds are, the minimal edits that
// insert or remove one, and the exact text of an attached file. Unit-tested in Node.
//
// Positions are editor positions: offsets into the "\n" line view of the whole note (BOM + frontmatter + body), where
// every line break counts as one, whatever bytes the note uses for it (doc-text.ts).
import { findEmbeds, splitNoteSource } from "@postapad/core";
import type { FormatEdit } from "../formatting";

/** A block embed: the attachment name and the editor range of its line (without the line break). */
export interface EmbedBlock {
  readonly name: string;
  readonly lineFrom: number;
  readonly lineTo: number;
}

/** Editor position where the body starts (after the BOM and the frontmatter). */
export function bodyStart(view: string): number {
  return view.length - splitNoteSource(view).body.length;
}

/** The block embeds of a note in line-view form, in document order. */
export function blockEmbeds(view: string): EmbedBlock[] {
  if (!view.includes("![[")) return [];
  const start = bodyStart(view);
  const out: EmbedBlock[] = [];
  for (const e of findEmbeds(view.slice(start))) {
    if (!e.block) continue;
    const from = start + e.from;
    const lineFrom = Math.max(start, view.lastIndexOf("\n", from - 1) + 1); // never the BOM
    const nl = view.indexOf("\n", from);
    out.push({ name: e.name, lineFrom, lineTo: nl === -1 ? view.length : nl });
  }
  return out;
}

/**
 * The edit that writes `embed` as a line of its own (FORMAT.md §6.5 "Writing"): after the line holding the caret, or
 * on that line when it is empty. A caret in the locked frontmatter counts as the start of the body. The caret ends
 * at the end of the embed line. New line breaks take the ending of their region (applyEdit).
 */
export function insertEmbedEdit(
  view: string,
  sel: { from: number; to: number },
  embed: string,
): FormatEdit {
  const at = Math.max(Math.min(sel.to, view.length), bodyStart(view));
  const lineFrom = view.lastIndexOf("\n", at - 1) + 1;
  const nl = view.indexOf("\n", at);
  const lineTo = nl === -1 ? view.length : nl;
  if (lineFrom === lineTo) {
    const end = lineFrom + embed.length;
    return { from: lineFrom, to: lineFrom, insert: embed, selFrom: end, selTo: end };
  }
  const end = lineTo + 1 + embed.length;
  return { from: lineTo, to: lineTo, insert: `\n${embed}`, selFrom: end, selTo: end };
}

/**
 * The edit that removes the line `[lineFrom, lineTo)` and one line break (the one after it, or before it on the last
 * line). The attachment is not touched. The caret goes to where the line was.
 */
export function removeLineEdit(view: string, lineFrom: number, lineTo: number): FormatEdit {
  if (lineTo < view.length) {
    return { from: lineFrom, to: lineTo + 1, insert: "", selFrom: lineFrom, selTo: lineFrom };
  }
  const from = Math.max(0, lineFrom - 1);
  return { from, to: lineTo, insert: "", selFrom: from, selTo: from };
}

/** The text of an attached file when its bytes are valid UTF-8 (a BOM is kept as U+FEFF), else `null`. */
export function decodeAttachmentText(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** The exact bytes of an edited text (UTF-8; U+FEFF at the start is written back as the BOM it was). */
export function encodeAttachmentText(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
