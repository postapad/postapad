// "Pristine" notes: a note that never got content. Pure TypeScript: no DOM, Node or Electron APIs.
// Used by the app to decide whether an empty note may be cleaned up. It is deliberately strict: anything that is
// not clearly "frontmatter Postapad generated + a body of only whitespace" is not pristine.

import { trimWhitespace } from "../format/lines";
import { parseNote } from "../format/parse";

/** The frontmatter keys Postapad itself writes into a new blank note. Any other key counts as content. */
const GENERATED_KEYS: ReadonlySet<string> = new Set(["id", "created", "updated", "postapad"]);

/**
 * True when the note text has a valid frontmatter with only generated keys (`id`, `created`, `updated`, `postapad`)
 * and a body that is empty or whitespace only (FORMAT.md Terms: the 25 White_Space characters). Unknown or invalid
 * keys, invalid or missing frontmatter, a read-only note, a title, topics, labels, dates: not pristine. BOM and CRLF
 * do not matter.
 */
export function isPristine(text: string): boolean {
  const note = parseNote(text);
  if (note.readOnly !== null) return false;
  const md = note.metadata;
  if (md.state !== "valid") return false;
  if (md.invalidKeys.length > 0 || md.unknownKeys.length > 0) return false;
  for (const e of note.entries) if (!GENERATED_KEYS.has(e.key)) return false;
  return trimWhitespace(note.source.body) === "";
}

/** True when `text` is only whitespace (FORMAT.md Terms). */
export const isBlankText = (text: string): boolean => trimWhitespace(text) === "";
