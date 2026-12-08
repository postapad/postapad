// The header line of a Flagmark review file and the key that ties a stored note to the PDF it reviews.
// Pure: no DOM, Node or Electron API.
import { splitNoteSource } from "../../format/parse";

export interface FlagmarkHeader {
  /** PDF file name as written in the header. */
  readonly pdf: string;
  /** Reviewer names as written (may be empty). */
  readonly names: string;
  /** First eight hex digits of the PDF's SHA-256, lower case. */
  readonly sha: string;
  readonly lineAlgo: number;
}

/** Frontmatter key of an imported review that holds the PDF hash prefix. */
export const FLAGMARK_SHA_KEY = "flagmark-sha256";

/** Title prefix of an imported review (fixed English, like the import group names). */
export const FLAGMARK_TITLE_PREFIX = "Review: ";

/** Where Flagmark lives; the "Open Flagmark" command opens it in the system browser. */
export const FLAGMARK_URL = "https://flagmark.isaack.dev";

const HEADER = /^# review: (.+?)(?: · (.*?))? · sha256:([0-9a-fA-F]{8}) · lineAlgo:(\d+)[ \t]*$/u;

/** Reads the first line of `text` as a Flagmark review header; `null` when it is not one. */
export function parseFlagmarkHeader(text: string): FlagmarkHeader | null {
  const end = text.search(/[\r\n]/u);
  const line = end === -1 ? text : text.slice(0, end);
  const m = HEADER.exec(line);
  if (m === null) return null;
  const pdf = (m[1] ?? "").trim();
  if (pdf === "") return null;
  return {
    pdf,
    names: (m[2] ?? "").trim(),
    sha: (m[3] ?? "").toLowerCase(),
    lineAlgo: Number(m[4]),
  };
}

/** Title of the note made from a review of `pdf`. */
export const flagmarkTitle = (pdf: string): string => `${FLAGMARK_TITLE_PREFIX}${pdf}`;

/** The PDF hash prefix an imported review note carries (`flagmark-sha256` in its frontmatter), or `null`. */
export function flagmarkShaOfNote(text: string): string | null {
  const yaml = splitNoteSource(text).frontmatter?.yaml ?? "";
  const m = /^flagmark-sha256:[ \t]*["']?([0-9a-fA-F]{8})["']?[ \t]*\r?$/mu.exec(yaml);
  return m === null ? null : (m[1] ?? "").toLowerCase();
}
