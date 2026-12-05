// Pure windowing math for the virtualized note list (DOM-free). Rows have one fixed height; the list renders
// only the rows inside the viewport plus an overscan margin, and any rows it must keep (the focused one).

export interface WindowInput {
  /** Number of rows in the list. */
  count: number;
  /** Height of one row in CSS pixels (> 0). */
  rowHeight: number;
  /** Scroll offset of the list viewport. */
  scrollTop: number;
  /** Height of the list viewport. */
  viewportHeight: number;
  /** Extra rows rendered above and below the viewport. */
  overscan: number;
  /** Rows that stay rendered wherever they are (e.g. the focused row). Out-of-range indices are ignored. */
  keep?: readonly number[];
}

/** Sorted, unique indices of the rows to render. */
export function visibleRange(input: WindowInput): number[] {
  const { count, overscan } = input;
  if (count <= 0) return [];
  const rowHeight = Math.max(1, input.rowHeight);
  const viewport = Math.max(0, input.viewportHeight);
  const maxTop = Math.max(0, count * rowHeight - viewport);
  const top = Math.min(Math.max(0, input.scrollTop), maxTop);
  const first = Math.max(0, Math.floor(top / rowHeight) - overscan);
  const last = Math.min(count, Math.ceil((top + viewport) / rowHeight) + overscan);
  const out: number[] = [];
  for (let i = first; i < last; i++) out.push(i);
  for (const k of input.keep ?? []) {
    if (Number.isInteger(k) && k >= 0 && k < count && (k < first || k >= last)) out.push(k);
  }
  return out.length > last - first ? out.sort((a, b) => a - b) : out;
}

/**
 * The scroll offset that brings row `index` fully into view with the least movement ("nearest"), or `null`
 * when it already is.
 */
export function revealOffset(
  index: number,
  rowHeight: number,
  scrollTop: number,
  viewportHeight: number,
): number | null {
  const top = index * rowHeight;
  const bottom = top + rowHeight;
  if (top < scrollTop) return top;
  if (bottom > scrollTop + viewportHeight) return Math.max(0, bottom - viewportHeight);
  return null;
}

/** Target row of a list navigation key, or `null` for any other key. */
export function navigateIndex(
  key: string,
  index: number,
  count: number,
  pageRows: number,
): number | null {
  if (count <= 0) return null;
  const page = Math.max(1, pageRows);
  let next: number;
  switch (key) {
    case "ArrowDown":
      next = index + 1;
      break;
    case "ArrowUp":
      next = index - 1;
      break;
    case "PageDown":
      next = index + page;
      break;
    case "PageUp":
      next = index - page;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = count - 1;
      break;
    default:
      return null;
  }
  return Math.min(count - 1, Math.max(0, next));
}
