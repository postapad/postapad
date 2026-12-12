// Math in the editor's Markdown parser (FORMAT.md 6.10): `InlineMath` for `$x$` and `$$x$$` inside a paragraph and
// `BlockMath` for a `$$` line pair, both with `MathMark` delimiters. The rules are the core scanner's (content/math.ts),
// so the editor, the read-only renderer and the Beamer export agree. The syntax tree only names the spans; the text
// is never changed, and the nodes inside a span are not parsed (no emphasis or labels inside math). DOM-free.
import { InlineContext, type BlockContext, type Line, type MarkdownConfig } from "@lezer/markdown";
import {
  MATH_FENCE_LINE,
  MAX_INLINE_MATH,
  findMathBlockEnd,
  inLinkContext,
  matchInlineMath,
} from "@postapad/core";

const DOLLAR = 36;

/**
 * The text from `start` to the first blank line after the opening line (plus the line that follows it), read in
 * growing chunks so a stray `$$` costs no more than the paragraph after it. Null when the opener is the last line.
 */
function readBlock(input: Reader, start: number, openLen: number): string | null {
  let size = 2048;
  for (;;) {
    const end = Math.min(input.length, start + size);
    let text = input.read(start, end);
    if (end < input.length) text = text.slice(0, Math.max(0, text.lastIndexOf("\n"))); // drop a cut line
    const rest = text.slice(openLen);
    if (end >= input.length || /\n[ \t]*\n/.test(rest) || /\n *\$\$[ \t]*(\n|$)/.test(rest))
      return text;
    size *= 2;
  }
}

interface Reader {
  read(from: number, to: number): string;
  length: number;
}

export const MathSyntax: MarkdownConfig = {
  defineNodes: [{ name: "InlineMath" }, { name: "BlockMath", block: true }, { name: "MathMark" }],
  parseInline: [
    {
      name: "InlineMath",
      before: "Escape",
      parse(cx: InlineContext, next: number, start: number) {
        if (next !== DOLLAR) return -1;
        // Look back on the line (for an open `[[` or `](`) and ahead no further than a span may reach.
        const back = Math.max(cx.offset, start - 200);
        const head = cx.slice(back, start);
        const text = cx.slice(start, Math.min(cx.end, start + MAX_INLINE_MATH + 2));
        if (inLinkContext(head + text, head.length)) return -1;
        const sp = matchInlineMath(text, 0);
        if (!sp) return -1;
        const open = sp.display ? 2 : 1;
        const end = start + sp.to;
        return cx.addElement(
          cx.elt("InlineMath", start, end, [
            cx.elt("MathMark", start, start + open),
            cx.elt("MathMark", end - open, end),
          ]),
        );
      },
    },
  ],
  parseBlock: [
    {
      name: "BlockMath",
      before: "FencedCode",
      parse(cx: BlockContext, line: Line) {
        // The block form is a top-level one (FORMAT.md 6.10): not inside a quote or a list item, where
        // `$$ ... $$` is read as the inline display form instead.
        if (line.next !== DOLLAR || cx.depth !== 1 || !MATH_FENCE_LINE.test(line.text))
          return false;
        const input = (cx as unknown as { input?: Reader }).input;
        if (!input) return false;
        const lineEnd = cx.lineStart + line.text.length;
        const rest = readBlock(input, cx.lineStart, line.text.length);
        const closeEnd = rest === null ? -1 : findMathBlockEnd(rest, line.text.length);
        if (closeEnd < 0 || rest === null) return false;
        const from = cx.lineStart + line.pos;
        const marks = [cx.elt("MathMark", from, from + 2)];
        let to = lineEnd;
        const lines = rest.slice(line.text.length + 1, closeEnd).split("\n").length;
        for (let k = 0; k < lines; k++) {
          if (!cx.nextLine()) break;
          to = cx.lineStart + line.text.length;
          if (k === lines - 1) {
            const closeAt = cx.lineStart + line.text.lastIndexOf("$$");
            marks.push(cx.elt("MathMark", closeAt, closeAt + 2));
          }
        }
        cx.nextLine();
        cx.addElement(cx.elt("BlockMath", from, to, marks));
        return true;
      },
    },
  ],
};
