// Finding a model's quote in a note and mapping the match back to body offsets. Comparison uses the same
// normalization as harness citations (`normalizeQuote`: NFC, plain quotes and dashes, whitespace runs as one space,
// a leading/trailing ellipsis on the quote ignored); case is kept: a quote must be the note's own words.
import { normalizeQuote } from "../harness/cite";

/** Shortest quote (normalized, UTF-16 units) accepted as evidence or as a source. */
export const DREAM_MIN_QUOTE = 4;
/** Longest quote accepted (normalized). */
export const DREAM_MAX_QUOTE = 600;

interface Folded {
  text: string;
  /** Per code unit of `text`: start and end offsets of the source cluster it came from. */
  from: number[];
  to: number[];
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** A code point that belongs to the previous cluster: a combining mark or a Hangul medial/final jamo. */
function attaches(cp: number): boolean {
  if ((cp >= 0x1160 && cp <= 0x11ff) || (cp >= 0xd7b0 && cp <= 0xd7ff)) return true;
  return /\p{M}/u.test(String.fromCodePoint(cp));
}

const QUOTE_MAP: Record<string, string> = {
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
  "‐": "-",
  "‑": "-",
  "‒": "-",
  "–": "-",
  "—": "-",
};

/**
 * The comparison form of `src` (as `normalizeQuote` without trimming) with a map back to `src` offsets. Clusters
 * (a base character plus its combining marks / jamo) are NFC-normalized one at a time so offsets stay exact.
 */
function fold(src: string): Folded {
  let text = "";
  const from: number[] = [];
  const to: number[] = [];
  let lastSpace = false;
  let i = 0;
  while (i < src.length) {
    let j = i + (isHigh(src.charCodeAt(i)) && isLow(src.charCodeAt(i + 1)) ? 2 : 1);
    while (j < src.length) {
      const cp = src.codePointAt(j)!;
      if (!attaches(cp)) break;
      j += cp > 0xffff ? 2 : 1;
    }
    const cluster = src.slice(i, j);
    if (/^\s+$/u.test(cluster)) {
      if (!lastSpace) {
        text += " ";
        from.push(i);
        to.push(j);
        lastSpace = true;
      }
    } else {
      // Each mapped character is a single BMP code unit, so a per-code-unit replace is exact here.
      const piece = cluster.normalize("NFC").replace(/[‘’“”‐-—]/gu, (c) => QUOTE_MAP[c] ?? c);
      for (let k = piece.length; k > 0; k--) {
        from.push(i);
        to.push(j);
      }
      text += piece;
      lastSpace = false;
    }
    i = j;
  }
  return { text, from, to };
}

export interface DreamQuoteMatch {
  /** Offsets of the first match in the source text. */
  from: number;
  to: number;
  /** How many times the quote occurs (1 or 2: "two" means "more than once"). */
  count: 1 | 2;
}

/** The normalized form of a quote, or null when it is too short or too long to count. */
export function dreamQuoteKey(quote: string): string | null {
  const q = normalizeQuote(quote);
  return q.length < DREAM_MIN_QUOTE || q.length > DREAM_MAX_QUOTE ? null : q;
}

/** Finds `quote` in `text` after normalization; null when absent or not a usable quote. */
export function findDreamQuote(
  text: string,
  quote: string,
  minLength = DREAM_MIN_QUOTE,
): DreamQuoteMatch | null {
  const q = normalizeQuote(quote);
  if (q.length < minLength || q.length > DREAM_MAX_QUOTE) return null;
  const f = fold(text);
  const at = f.text.indexOf(q);
  if (at < 0) return null;
  const again = f.text.indexOf(q, at + 1);
  return { from: f.from[at]!, to: f.to[at + q.length - 1]!, count: again < 0 ? 1 : 2 };
}

/** How often `needle` occurs verbatim in `text` (0, 1 or 2 = more than once). */
export function dreamCountExact(text: string, needle: string): 0 | 1 | 2 {
  if (needle === "" || !text.includes(needle)) return 0;
  return text.includes(needle, text.indexOf(needle) + 1) ? 2 : 1;
}
