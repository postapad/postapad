// Whole-note code mode (FORMAT.md section 3.3, frontmatter `code`). Pure and DOM-free.
import { isCodeNote, markdownBody, noteCodeMode, parseNote, splitNoteSource } from "@postapad/core";

/** The `code` value of a stored text (or of its frontmatter prefix): false, true or a language id. */
export function codeModeOf(text: string): boolean | string {
  return noteCodeMode(parseNote(text).metadata.known);
}

/** Whether the text is a note in code mode. */
export const isCodeText = (text: string): boolean => isCodeNote(parseNote(text).metadata.known);

/**
 * The body of a stored text that labels, checkboxes and links are found in: the body, or "" for a code note
 * (FORMAT.md section 6). Only a frontmatter that mentions `code` is parsed, so indexing stays cheap.
 */
export function markdownBodyOf(text: string): string {
  const src = splitNoteSource(text);
  if (!src.frontmatter?.yaml.includes("code")) return src.body;
  return markdownBody(parseNote(text));
}

/** The frontmatter patch that toggles code mode: set `true`, or remove the key (a language id is dropped too). */
export const codeTogglePatch = (text: string): { code: true | null } => ({
  code: isCodeText(text) ? null : true,
});

/** The language id of a code note's `code` key (`code: python`), or null for `true`, `false` and no key. */
export function codeLanguageOf(text: string): string | null {
  const v = codeModeOf(text);
  return typeof v === "string" ? v : null;
}
