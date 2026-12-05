// Checkbox extraction (FORMAT.md §6.1): GFM task list items, code excluded.
// Pure TypeScript: no DOM, Node or Electron APIs.

import { scanBody } from "./scan";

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
}

/** Task list items of `body` in order (`- [ ]`, `* [x]`, `1. [X]`, nested, quoted). */
export function findCheckboxes(body: string): CheckboxItem[] {
  const items: CheckboxItem[] = [];
  for (const l of scanBody(body)) {
    if (l.taskFrom < 0) continue;
    const c = l.text[l.taskFrom + 1]!;
    items.push({
      line: l.line,
      from: l.start + l.taskFrom,
      offset: l.start + l.taskFrom + 1,
      checked: c !== " ",
      text: l.text.slice(l.taskFrom + 3).trim(),
    });
  }
  return items;
}
