// The part of a note that the Markdown body conventions (FORMAT.md §6: checkboxes, labels, links) apply to.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { isCodeNote } from "../format/accessors";
import type { ParsedNote } from "../format/parse";

/**
 * The body to scan for checkboxes, labels and links: the note's body, or `""` for a code note (§3.3), whose
 * whole body is code. Full-text search still uses the whole body.
 */
export function markdownBody(note: ParsedNote): string {
  return isCodeNote(note.metadata.known) ? "" : note.source.body;
}
