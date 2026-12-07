// Title of a copy made from another note's text: the original display title, marked. Used for recovered copies
// (`Recovered: `) and sync conflict copies (`Conflict: `). Stored data, so the prefixes are never translated.

import { displayTitle } from "../content/title";
import { parseNote } from "./parse";

/** Code points of the original title kept in a marked copy's title. */
export const COPY_TITLE_MAX_CODE_POINTS = 80;

export const RECOVERED_TITLE_PREFIX = "Recovered: ";
export const CONFLICT_COPY_TITLE_PREFIX = "Conflict: ";

/** `prefix` + the first 80 code points of `sourceText`'s display title (NFC). */
export function copyTitle(sourceText: string, prefix: string = RECOVERED_TITLE_PREFIX): string {
  const title = displayTitle(parseNote(sourceText)).normalize("NFC");
  return `${prefix}${Array.from(title).slice(0, COPY_TITLE_MAX_CODE_POINTS).join("")}`;
}
