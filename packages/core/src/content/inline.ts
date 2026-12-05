// Inline tokenizer shared by label detection (FORMAT.md §6.2): brackets, GFM
// strikethrough pairs and code spans/escapes inside one paragraph-like run.
// Pure TypeScript: no DOM, Node or Electron APIs.

import type { ScannedLine } from "./scan";

/** Consecutive text lines whose inline content is scanned as one unit. */
export interface InlineRun {
  /** Inline content of the lines, joined by `\n`. */
  readonly text: string;
  /** `offsets[i]` = body offset of `text[i]`. */
  readonly offsets: readonly number[];
}

/** Groups the inline content of text and heading lines into runs. */
export function buildRuns(lines: readonly ScannedLine[]): InlineRun[] {
  const runs: InlineRun[] = [];
  let text = "";
  let offsets: number[] = [];
  const flush = (): void => {
    if (text !== "") runs.push({ text, offsets });
    text = "";
    offsets = [];
  };
  for (const l of lines) {
    if (l.kind !== "text" && l.kind !== "heading") {
      flush();
      continue;
    }
    if (l.kind === "heading" || l.listItem) flush();
    else if (text !== "") {
      text += "\n";
      offsets.push(-1);
    }
    for (let i = l.inlineFrom; i < l.text.length; i++) {
      text += l.text[i]!;
      offsets.push(l.start + i);
    }
    if (l.kind === "heading") flush();
  }
  flush();
  return runs;
}

export interface BracketPair {
  /** Index of `[` in the run text. */
  readonly open: number;
  /** Index of `]` in the run text. */
  readonly close: number;
  /** `!` directly before `[` (image). */
  readonly image: boolean;
}

export interface StrikePair {
  /** Index of the first `~` of the opening `~~`. */
  readonly open: number;
  /** Index of the first `~` of the closing `~~`. */
  readonly close: number;
}

/** A code span of a run: from its first backtick to just after its last. */
export interface CodeSpanRange {
  readonly open: number;
  readonly end: number;
}

export interface RunTokens {
  readonly brackets: readonly BracketPair[];
  readonly strikes: readonly StrikePair[];
  /** Closed code spans in order. */
  readonly codes: readonly CodeSpanRange[];
}

const isSpace = (c: string | undefined): boolean => c === undefined || /\s/.test(c);

/** Maximal backtick runs of `s`, grouped by length (starts ascending), each with a cursor. */
function backtickRuns(s: string): Map<number, { starts: number[]; cur: number }> {
  const byLen = new Map<number, { starts: number[]; cur: number }>();
  for (let i = s.indexOf("`"); i !== -1 && i < s.length; i++) {
    if (s[i] !== "`") continue;
    let e = i + 1;
    while (s[e] === "`") e++;
    const entry = byLen.get(e - i);
    if (entry) entry.starts.push(i);
    else byLen.set(e - i, { starts: [i], cur: 0 });
    i = e - 1;
  }
  return byLen;
}

/** Tokenizes a run: code spans and backslash escapes are skipped entirely. */
export function tokenizeRun(s: string): RunTokens {
  const brackets: BracketPair[] = [];
  const strikes: StrikePair[] = [];
  const codes: CodeSpanRange[] = [];
  const stack: { pos: number; image: boolean }[] = [];
  let pending: number | null = null;
  let runs: Map<number, { starts: number[]; cur: number }> | null = null;
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\" && i + 1 < s.length) {
      i += 2;
    } else if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      // A code span closes at the next backtick run of exactly the same length. Openers move
      // forward, so each length keeps a cursor into its list of run starts.
      runs ??= backtickRuns(s);
      const entry = runs.get(n);
      let end = -1;
      if (entry) {
        while (entry.cur < entry.starts.length && entry.starts[entry.cur]! <= i + n) entry.cur++;
        const p = entry.starts[entry.cur];
        if (p !== undefined) end = p + n;
      }
      if (end !== -1) codes.push({ open: i, end });
      i = end === -1 ? i + n : end;
    } else if (c === "[") {
      stack.push({ pos: i, image: s[i - 1] === "!" });
      i++;
    } else if (c === "]") {
      const o = stack.pop();
      if (o) brackets.push({ open: o.pos, close: i, image: o.image });
      i++;
    } else if (c === "~") {
      let n = 1;
      while (s[i + n] === "~") n++;
      if (n === 2) {
        const canClose = !isSpace(s[i - 1]);
        const canOpen = !isSpace(s[i + 2]);
        if (pending !== null && canClose) {
          strikes.push({ open: pending, close: i });
          pending = null;
        } else if (canOpen) pending = i;
      }
      i += n;
    } else i++;
  }
  return { brackets, strikes, codes };
}
