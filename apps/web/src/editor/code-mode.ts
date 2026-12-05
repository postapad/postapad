// Whole-note code mode (FORMAT.md section 3.3, frontmatter `code`). Pure and DOM-free.
import { noteCodeMode, parseNote } from "@postapad/core";

/** The `code` value of a stored text (or of its frontmatter prefix): false, true or a language id. */
export function codeModeOf(text: string): boolean | string {
  return noteCodeMode(parseNote(text).metadata.known);
}

/** Whether the text is a note in code mode. */
export const isCodeText = (text: string): boolean => codeModeOf(text) !== false;

/** The frontmatter patch that toggles code mode: set `true`, or remove the key (a language id is dropped too). */
export const codeTogglePatch = (text: string): { code: true | null } => ({
  code: isCodeText(text) ? null : true,
});
