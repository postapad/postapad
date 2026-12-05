// The editor never shows the BOM and frontmatter of a note. Pure, DOM-free.
import { splitNoteSource } from "@postapad/core";

/** Splits stored text into the part the editor never shows (BOM + frontmatter) and the part it edits. */
export function splitForEditor(text: string): { prefix: string; body: string } {
  const { body } = splitNoteSource(text);
  return { prefix: text.slice(0, text.length - body.length), body };
}
