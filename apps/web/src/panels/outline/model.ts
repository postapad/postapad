// Pure helpers of the outline panel (unit-tested): which heading the caret is under, and the indent of a row.
import { formatNoteLink, type OutlineItem } from "@postapad/core";

/** Index of the last heading that starts at or before `pos`, or -1 (the caret is above the first heading). */
export function activeHeading(items: readonly OutlineItem[], pos: number): number {
  let lo = 0;
  let hi = items.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid]!.from <= pos) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/**
 * Indent steps of each item: a heading is indented one step deeper than the nearest earlier heading of a lower
 * level, so a note that starts at `###` or skips levels still looks like a tree.
 */
export function indentSteps(items: readonly OutlineItem[]): number[] {
  const stack: number[] = [];
  return items.map((it) => {
    while (stack.length > 0 && stack[stack.length - 1]! >= it.level) stack.pop();
    stack.push(it.level);
    return stack.length - 1;
  });
}

/** The text "Copy link to heading" puts on the clipboard: `[[ID#anchor|text]]`. */
export const headingLink = (id: string, item: OutlineItem): string =>
  formatNoteLink(id, { anchor: item.anchor, text: item.text });
