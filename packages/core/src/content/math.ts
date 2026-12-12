// Math in notes (FORMAT.md 6.10): `$x$` inline, `$$x$$` display, and a `$$` line pair as a display block. A display
// convention only: the stored text is never changed and no other scanner (labels, links) knows about math. One scanner
// serves the editor's parser, the read-only renderer and the Beamer export, so all of them agree on what is math.
// DOM-free.

/** One math span: `[from, to)` includes its `$` delimiters; `tex` is the text between them as written. */
export interface MathSpan {
  from: number;
  to: number;
  tex: string;
  /** `$$ ... $$` (inline form or a block): drawn display-style. */
  display: boolean;
  /** A `$$` line pair of its own (the block form). */
  block: boolean;
}

/** An inline span is looked for at most this far ahead (keeps a note full of stray `$` linear). */
export const MAX_INLINE_MATH = 4000;

const DOLLAR = "$";
const isSpace = (c: string | undefined): boolean => c === undefined || /\s/.test(c);
const BLANK_LINE = /\n[ \t]*\n/;
/** A line that is only `$$` (at most 3 spaces of indent). */
export const MATH_FENCE_LINE = /^ {0,3}\$\$[ \t]*$/;

/**
 * The inline math span starting at `s[i]` (which must be `$`), or null. Rules: the opening `$` is not followed by
 * whitespace, the closing `$` is not preceded by whitespace and not followed by an ASCII digit (so `$5 and $6` and
 * `$5/$6` are text), the content is not empty and holds no blank line, `\x` is skipped (`\$` is a literal dollar).
 * `$$ ... $$` is display-style; its closing `$$` has no spacing rule. Only the first candidate closer is tried.
 */
export function matchInlineMath(s: string, i: number): MathSpan | null {
  if (s[i] !== DOLLAR) return null;
  const dbl = s[i + 1] === DOLLAR;
  const open = dbl ? 2 : 1;
  const limit = Math.min(s.length, i + MAX_INLINE_MATH);
  let end = -1;
  for (let j = i + open; j < limit; j++) {
    const c = s[j];
    if (c === "\\") j++;
    else if (c === DOLLAR && (!dbl || s[j + 1] === DOLLAR)) {
      end = j;
      break;
    }
  }
  if (end <= i + open) return null;
  const tex = s.slice(i + open, end);
  // A backtick inside would make `$6 and `$x$`` pair a price with the dollar of a code span: not math.
  if (BLANK_LINE.test(tex) || tex.includes("`")) return null;
  if (dbl) {
    if (tex.trim() === "") return null;
  } else if (isSpace(tex[0]) || isSpace(tex[tex.length - 1]) || /[0-9]/.test(s[end + 1] ?? "")) {
    return null;
  }
  return { from: i, to: end + open, tex, display: dbl, block: false };
}

/**
 * Whether `s[i]` sits inside a note link (`[[...`) or a link destination (`](...`) that is still open on its line:
 * a `$` there is part of the address or label, never math.
 */
export function inLinkContext(s: string, i: number): boolean {
  const start = s.lastIndexOf("\n", i - 1) + 1;
  const head = s.slice(start, i);
  const wiki = head.lastIndexOf("[[");
  if (wiki >= 0 && !head.slice(wiki + 2).includes("]]")) return true;
  const dest = head.lastIndexOf("](");
  return dest >= 0 && !head.slice(dest + 2).includes(")");
}

/**
 * The closing line of a `$$` block whose opening line ends at `openEnd` (the offset of its line break, or the text
 * end): the offset just after the closing `$$`, or -1 when there is none before a blank line. `strip` removes a
 * line's container prefix (quote markers, indentation); the default drops leading blanks and `>`.
 */
export function findMathBlockEnd(
  s: string,
  openEnd: number,
  strip: (line: string) => string = (l) => l.replace(/^[\s>]*/, ""),
): number {
  let pos = openEnd;
  while (pos < s.length) {
    const lineFrom = pos + 1;
    let lineTo = s.indexOf("\n", lineFrom);
    if (lineTo < 0) lineTo = s.length;
    const text = strip(s.slice(lineFrom, lineTo));
    if (text.trim() === "") return -1;
    if (/^\$\$[ \t]*$/.test(text)) return lineTo;
    pos = lineTo;
    if (lineTo >= s.length) break;
  }
  return -1;
}

/** Code spans, autolinks, bare addresses and note links: `$` inside them is not math. Returns the end to skip to. */
function skipVerbatim(s: string, i: number): number {
  const c = s[i];
  if (c === "`") {
    let n = 1;
    while (s[i + n] === "`") n++;
    const run = "`".repeat(n);
    const close = s.indexOf(run, i + n);
    return close > 0 ? close + n : i + n;
  }
  if (c === "<") {
    const m = /^<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>/.exec(s.slice(i, i + 2000));
    return m ? i + m[0].length : i + 1;
  }
  if (c === "[" && s[i + 1] === "[") {
    const close = s.indexOf("]]", i + 2);
    const nl = s.indexOf("\n", i + 2);
    return close > 0 && (nl < 0 || close < nl) ? close + 2 : i + 2;
  }
  if (c === "]" && s[i + 1] === "(") {
    const close = s.indexOf(")", i + 2);
    const nl = s.indexOf("\n", i + 2);
    return close > 0 && (nl < 0 || close < nl) ? close + 1 : i + 2;
  }
  if ((c === "h" || c === "H") && /^https?:\/\/[^\s<]+/i.test(s.slice(i, i + 2000))) {
    const m = /^https?:\/\/[^\s<]+/i.exec(s.slice(i, i + 2000));
    return i + (m?.[0].length ?? 1);
  }
  return i + 1;
}

/**
 * Every math span of a note body, in order: `$$` line pairs and inline spans, never inside fenced code, code spans,
 * autolinks, bare addresses, note links or link destinations. Pass the body without the frontmatter.
 */
export function findMath(body: string): MathSpan[] {
  const out: MathSpan[] = [];
  let fence: string | null = null;
  let pos = 0;
  while (pos <= body.length) {
    let lineEnd = body.indexOf("\n", pos);
    if (lineEnd < 0) lineEnd = body.length;
    const line = body.slice(pos, lineEnd);
    const fm = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence !== null) {
      if (
        fm &&
        fm[1]!.startsWith(fence[0]!) &&
        fm[1]!.length >= fence.length &&
        /^\s*$/.test(line.slice(fm[0].length))
      )
        fence = null;
      pos = lineEnd + 1;
      continue;
    }
    if (fm) {
      fence = fm[1]!;
      pos = lineEnd + 1;
      continue;
    }
    if (MATH_FENCE_LINE.test(line)) {
      const end = findMathBlockEnd(body, lineEnd);
      if (end > 0) {
        const innerFrom = lineEnd + 1;
        const closeFrom = body.lastIndexOf("\n", end - 1);
        out.push({
          from: pos + line.indexOf("$"),
          to: end,
          tex: body.slice(innerFrom, Math.max(innerFrom, closeFrom)),
          display: true,
          block: true,
        });
        pos = end + 1;
        continue;
      }
    }
    // Inline spans of this line, and (for a span that continues on the next lines) of the paragraph.
    let i = pos;
    while (i < lineEnd) {
      const c = body[i]!;
      if (c === "\\") {
        i += 2;
      } else if (c === DOLLAR) {
        const sp = inLinkContext(body, i) ? null : matchInlineMath(body, i);
        if (sp) {
          out.push(sp);
          i = sp.to;
        } else i += body[i + 1] === DOLLAR ? 2 : 1;
      } else i = skipVerbatim(body, i);
    }
    // A span that ran past the line end (a multi-line span) moves on to the line it ends on.
    if (i > lineEnd) {
      const nl = body.indexOf("\n", i);
      lineEnd = nl < 0 ? body.length : nl;
    }
    pos = lineEnd + 1;
  }
  return out;
}
