// Checkbox extraction (FORMAT.md §6.1, stamps §6.4): GFM task list items, code excluded.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { buildRuns, tokenizeRun, type CodeSpanRange, type InlineRun } from "./inline";
import { scanBody } from "./scan";
import { STAMP_MARK, stampsIn, type StampSpan } from "./stamps";

export interface CheckboxItem {
  /** 0-based line number in the body. */
  readonly line: number;
  /** UTF-16 offset in the body of the `[` of the marker. */
  readonly from: number;
  /** UTF-16 offset in the body of the character inside the brackets (the one a toggle rewrites). */
  readonly offset: number;
  readonly checked: boolean;
  /** Text after the marker, trimmed at the end (inline markup kept). */
  readonly text: string;
  /** UTF-16 offset in the body of the end of the line (before its line ending). */
  readonly lineEnd: number;
  /** The resolve time as written (FORMAT.md §6.4); null when open or without a stamp. */
  readonly resolvedAt: string | null;
  /** The item's stamp when checked, body offsets; else null. */
  readonly stamp: StampSpan | null;
  /** The stamp that would be the item's if it were checked (a left-over stamp when open); else null. */
  readonly leftover: StampSpan | null;
}

/** What may follow a checkbox stamp: spaces and tabs, then at most one `\` (a hard line break). */
const isTail = (rest: string): boolean => /^[ \t]*\\?$/.test(rest);

function inRanges(codes: readonly CodeSpanRange[], pos: number): boolean {
  let lo = 0;
  let hi = codes.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const c = codes[mid]!;
    if (pos < c.open) hi = mid - 1;
    else if (pos >= c.end) lo = mid + 1;
    else return true;
  }
  return false;
}

/** Task list items of `body` in order (`- [ ]`, `* [x]`, `1. [X]`, nested, quoted). */
export function findCheckboxes(body: string): CheckboxItem[] {
  const items: CheckboxItem[] = [];
  let runs: Map<number, InlineRun> | null = null;
  const tokens = new Map<InlineRun, readonly CodeSpanRange[]>();
  const lines = scanBody(body);
  for (const l of lines) {
    if (l.taskFrom < 0) continue;
    const c = l.text[l.taskFrom + 1]!;
    const checked = c !== " ";
    let leftover: StampSpan | null = null;
    if (l.text.includes(STAMP_MARK)) {
      runs ??= new Map(buildRuns(lines).map((r) => [r.offsets[0]!, r]));
      const run = runs.get(l.start + l.inlineFrom);
      let codes: readonly CodeSpanRange[] = [];
      if (run) {
        codes = tokens.get(run) ?? tokenizeRun(run.text).codes;
        tokens.set(run, codes);
      }
      const found = stampsIn(
        l.text,
        l.taskFrom + 3,
        (m) => m >= l.inlineFrom && inRanges(codes, m - l.inlineFrom),
      );
      const last = found[found.length - 1];
      if (last && !l.text.startsWith("~~", last.from - 2) && isTail(l.text.slice(last.to))) {
        leftover = {
          from: l.start + last.from,
          timeFrom: l.start + last.timeFrom,
          to: l.start + last.to,
          time: last.time,
        };
      }
    }
    const stamp = checked ? leftover : null;
    items.push({
      line: l.line,
      from: l.start + l.taskFrom,
      offset: l.start + l.taskFrom + 1,
      checked,
      text: l.text.slice(l.taskFrom + 3).trim(),
      lineEnd: l.start + l.text.length,
      resolvedAt: stamp ? stamp.time : null,
      stamp,
      leftover,
    });
  }
  return items;
}
