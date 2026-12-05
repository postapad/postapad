// Setting the frontmatter `updated` value after a body edit (FORMAT.md §3.3, §3.4). Pure and DOM-free.
//
// The editor saves its body often (debounced); `updated` is set only at the end of an edit session (idle, blur,
// page hidden, note switch, explicit save), so it is not rewritten on every keystroke and never in the middle of an
// IME composition. These helpers decide what that write changes: only the `updated` value, in place.
import { formatDateTime, parseNote, updateMetadata } from "@postapad/core";

/**
 * The prefix (BOM + frontmatter, as split by `splitForEditor`) with `updated` set to `at`, or `null` when nothing
 * may or need be written: no frontmatter (a body edit never creates one), invalid YAML, an invalid `id`, a note
 * that must not be rewritten, or the same value already. Only the value text of an existing `updated` line changes
 * (key, spacing, comment and line ending are kept); a missing key is inserted at its canonical place.
 */
export function stampPrefix(prefix: string, at: string): string | null {
  let note;
  try {
    note = parseNote(prefix);
  } catch {
    return null;
  }
  if (note.metadata.state !== "valid" || note.source.body !== "") return null;
  let out: string;
  try {
    out = updateMetadata(prefix, { updated: at });
  } catch {
    return null; // read-only, invalid id or an edit that would not read back: leave the block alone
  }
  return out === prefix ? null : out;
}

/** The raw text of the `updated` key's lines (`undefined` if absent or the frontmatter is not valid). */
export function updatedRaw(prefix: string): string | undefined {
  try {
    const e = parseNote(prefix).entries.find((x) => x.key === "updated");
    return e ? prefix.slice(e.from, e.to) : undefined;
  } catch {
    return undefined;
  }
}

/** Now as a FORMAT date-time with the device's local offset (whole seconds). */
export const nowStamp = (now: () => Date = () => new Date(), offsetMinutes?: number): string =>
  formatDateTime(now(), offsetMinutes);
