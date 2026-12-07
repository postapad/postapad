// The context line of a backlink: the text line a link sits on, as plain text (never HTML).

/** Longest context line shown, in UTF-16 units (an ellipsis marks a cut). */
export const CONTEXT_MAX = 160;

/** Control characters (except none) and runs of white space collapse to one space. */
const tidy = (s: string): string =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();

/**
 * The line of `text` that holds offset `from`, tidied and cut to `CONTEXT_MAX` around the link
 * (`from`..`to`). Never splits a surrogate pair. Empty when the offset is outside the text.
 */
export function contextLine(text: string, from: number, to: number = from): string {
  if (from < 0 || from > text.length) return "";
  const start = Math.max(text.lastIndexOf("\n", from - 1), text.lastIndexOf("\r", from - 1)) + 1;
  const nl = text.indexOf("\n", from);
  const cr = text.indexOf("\r", from);
  const end = Math.min(nl < 0 ? text.length : nl, cr < 0 ? text.length : cr);
  let line = text.slice(start, end);
  let a = from - start;
  if (line.length > CONTEXT_MAX * 2) {
    // Keep a window around the link before tidying so a huge line stays cheap.
    const mid = Math.floor((a + (to - start)) / 2);
    const lo = Math.max(0, mid - CONTEXT_MAX);
    line = text.slice(start + lo, Math.min(end, start + lo + CONTEXT_MAX * 2));
    a -= lo;
  }
  const out = tidy(line);
  if (out.length <= CONTEXT_MAX) return out;
  const center = Math.min(Math.max(a, 0), out.length);
  let lo = Math.max(0, center - Math.floor(CONTEXT_MAX / 2));
  let hi = Math.min(out.length, lo + CONTEXT_MAX);
  lo = Math.max(0, hi - CONTEXT_MAX);
  const isLow = (i: number) => {
    const c = out.charCodeAt(i);
    return c >= 0xdc00 && c <= 0xdfff;
  };
  if (lo > 0 && isLow(lo)) lo++;
  if (hi < out.length && isLow(hi)) hi--;
  return (lo > 0 ? "…" : "") + out.slice(lo, hi) + (hi < out.length ? "…" : "");
}

/**
 * A context line as reading text: `[[id|Title]]` becomes Title, `[[Title]]` its inner text, and the emphasis
 * markers `**`, `__`, `~~`, `*` and `_` around words are dropped. Dates and other plain text stay untouched.
 */
export function readableSnippet(line: string): string {
  return line
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
    .replace(/\[\[([^\]]*)\]\]/g, "$1")
    .replace(/\[\[[^\]|]*\|([^\]]*?)(…?)$/, "$1$2")
    .replace(/\[\[[^\]|]*(…?)$/, "$1")
    .replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(^|[\s(])([*_])(?=\S)(.+?)(?<=\S)\2(?=$|[\s).,;:!?])/g, "$1$3")
    .replace(/\s+/g, " ")
    .trim();
}
