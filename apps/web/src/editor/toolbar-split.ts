// The formatting toolbar has two layouts and nothing in between: one row when everything fits, else exactly two
// rows (mode switch + path/Properties on top, all formatting buttons below). Flex wrapping used to break it into
// ragged rows that changed with every few pixels of width.
//
// The width everything needs is measured from the items' own sizes, which are the same in both layouts, so the
// choice never flips back and forth. It is written as `data-split` on the toolbar (CSS does the layout).

/** The group path counts with at most this width: a longer path is shortened with an ellipsis instead. */
const CRUMBS_CAP = 160;

const px = (v: string): number => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

/** Width of a flex row's content: its items side by side with the row's gaps and padding. */
function rowWidth(row: HTMLElement): number {
  const cs = getComputedStyle(row);
  const gap = px(cs.columnGap);
  let w = px(cs.paddingLeft) + px(cs.paddingRight);
  let n = 0;
  for (const child of Array.from(row.children) as HTMLElement[]) {
    if (child.offsetWidth === 0 && child.scrollWidth === 0) continue; // not rendered
    let cw = Math.max(child.offsetWidth, child.scrollWidth);
    if (child.classList.contains("editor-crumbs")) cw = Math.min(cw, CRUMBS_CAP);
    w += cw + (n > 0 ? gap : 0);
    n += 1;
  }
  return w;
}

/** The width the toolbar needs to show everything in one row. */
export function oneRowWidth(bar: HTMLElement): number {
  const cs = getComputedStyle(bar);
  const gap = px(cs.columnGap);
  let w = px(cs.paddingLeft) + px(cs.paddingRight);
  let n = 0;
  for (const child of Array.from(bar.children) as HTMLElement[]) {
    const cw =
      child.classList.contains("editor-toolbar-format") ||
      child.classList.contains("editor-toolbar-end")
        ? rowWidth(child)
        : child.offsetWidth;
    if (cw === 0) continue;
    w += cw + (n > 0 ? gap : 0);
    n += 1;
  }
  return w;
}

/** Keeps `data-split` on the toolbar up to date; returns the cleanup. */
export function watchToolbarSplit(bar: HTMLElement): () => void {
  const update = () => {
    // 1px slack for sub-pixel rounding of the measured widths.
    bar.toggleAttribute("data-split", oneRowWidth(bar) > bar.clientWidth + 1);
  };
  const ro = new ResizeObserver(update);
  ro.observe(bar);
  // Buttons appear and labels change (AI menu, path, language) without the toolbar itself resizing.
  const mo = new MutationObserver(update);
  mo.observe(bar, { childList: true, subtree: true, characterData: true });
  void document.fonts.ready.then(update);
  update();
  return () => {
    ro.disconnect();
    mo.disconnect();
  };
}
