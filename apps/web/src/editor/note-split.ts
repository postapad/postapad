// The BOM and frontmatter of a note (the locked "prefix" in the editor) and the body it edits. Pure, DOM-free.
import { splitNoteSource } from "@postapad/core";

/** Splits stored text into the part the editor protects (BOM + frontmatter) and the part it edits. */
export function splitForEditor(text: string): { prefix: string; body: string } {
  const { body } = splitNoteSource(text);
  return { prefix: text.slice(0, text.length - body.length), body };
}

/**
 * The prefix as the editor locks it. A closing `---` may be the last line of the file without a line break (the
 * body is then empty); the editor adds the file's first line ending after it, so the body starts on its own line
 * and typing can never join the closing line. The stored text keeps no break until the body has text (joinNote).
 */
export function editorPrefix(prefix: string): string {
  if (prefix === "" || /[\r\n]$/.test(prefix)) return prefix;
  const eol = /\r\n|\r|\n/.exec(prefix);
  return eol ? prefix + eol[0] : prefix;
}

/** Stored prefix + body: a non-empty body never joins a closing `---` written without a line break. */
export function joinNote(prefix: string, body: string): string {
  return body === "" ? prefix : editorPrefix(prefix) + body;
}
