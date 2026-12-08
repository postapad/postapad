// Citations in a harness answer: `[cite:ID]` or `[cite:ID "exact quote"]`. A citation is verified only when the
// note was read with `read_note` in this run and the quote (if given) is in the text that was actually shown.
import type { HarnessCitation } from "./types";

/** The syntax the model is told to use (also in the system prompt). */
export const CITE_SYNTAX = '[cite:NOTE_ID "exact words from the note"]';

const MAX_QUOTE = 600;

// `[cite:ID]`, `[cite: ID]`, `[cite:ID "quote"]`; the quote ends at the first `"]` on the same line. Curly quotes
// are accepted because models often produce them.
const CITE_RE = /\[cite:\s*([A-Za-z0-9_-]{1,64})(?:\s+["“]([^\r\n]{1,600}?)["”])?\s*\]/gu;

// A quote written right after a bare tag: `[cite:ID] "words"`. Only used when the words verify exactly (see below).
const TRAILING_QUOTE_RE = /^[ \t]*["“]([^\r\n"”\[]{1,600}?)["”]/u;

export interface ParsedCitation {
  noteId: string;
  quote: string | null;
  from: number;
  to: number;
}

/** Every citation in `text`, in order of appearance. */
export function parseCitations(text: string): ParsedCitation[] {
  const out: ParsedCitation[] = [];
  for (const m of text.matchAll(CITE_RE)) {
    const quote = m[2]?.trim() ?? "";
    out.push({
      noteId: m[1]!,
      quote: quote === "" ? null : quote.slice(0, MAX_QUOTE),
      from: m.index,
      to: m.index + m[0].length,
    });
  }
  return out;
}

/**
 * Comparison form: NFC, curly quotes and dashes made plain, whitespace runs to one space, an ellipsis at either
 * end dropped (models mark shortened quotes with it). Case is kept: a quote must be the note's words.
 */
export function normalizeQuote(s: string): string {
  return s
    .normalize("NFC")
    .replace(/[‘’]/gu, "'")
    .replace(/[“”]/gu, '"')
    .replace(/[‐‑‒–—]/gu, "-")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/^(?:\.\.\.|…)\s*/u, "")
    .replace(/\s*(?:\.\.\.|…)$/u, "")
    .trim();
}

/** What the run read: the shown text of a note, or undefined when it was not read. */
export type SeenLookup = (noteId: string) => { title: string; shownText: string } | undefined;

/** Parses and checks every citation of `text` against what was shown in the run. */
export function verifyCitations(text: string, seen: SeenLookup): HarnessCitation[] {
  return parseCitations(text).map((c) => {
    const note = seen(c.noteId);
    if (note === undefined) return { ...c, status: "not-read", title: null };
    if (c.quote === null) {
      // Small local models often write the quote after the tag instead of inside it. Take it as the citation's
      // quote only when it is the note's own words; otherwise it stays plain answer text and the tag is bare.
      const m = TRAILING_QUOTE_RE.exec(text.slice(c.to));
      const q = m === null ? "" : normalizeQuote(m[1]!);
      if (m !== null && q !== "" && normalizeQuote(note.shownText).includes(q))
        return {
          ...c,
          quote: m[1]!.trim(),
          to: c.to + m[0].length,
          status: "verified",
          title: note.title,
        };
      return { ...c, status: "verified", title: note.title };
    }
    const q = normalizeQuote(c.quote);
    const ok = q !== "" && normalizeQuote(note.shownText).includes(q);
    return { ...c, status: ok ? "verified" : "quote-not-found", title: note.title };
  });
}
