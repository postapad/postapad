// Graph canvas helpers that depend only on positions and text sizes (no timing): spreading a settled layout over
// the canvas, fitting the view with the labels counted in, and placing labels so they avoid dots and each other.
// Everything here is deterministic: the same layout and canvas always give the same result.

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PlacedLabel {
  text: string;
  x: number;
  y: number;
}

const LABEL_GAP = 4;
export const MARGIN = 12;
const SHORT = 14;

/** The label font at the canvas's pixel scale (labels keep one screen size whatever the zoom). */
export const labelFont = (px: number, bold = false): string =>
  `${bold ? "bold " : ""}${12 * px}px sans-serif`;

export const labelHeight = (px: number): number => 14 * px;

const overlaps = (a: Box, b: Box, pad = 2): boolean =>
  a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;

const shorten = (name: string, max: number): string =>
  name.length > max ? name.slice(0, max - 1) + "…" : name;

/**
 * Stretches a settled layout so its width and height follow the canvas shape: a force layout comes out as a
 * round cloud, which would leave a wide canvas mostly empty at the sides. Positions only move outwards from
 * the middle of the cloud, by at most 3x per axis, so neighbours keep their order.
 */
export function spreadLayout(pos: Float64Array, count: number, aspect: number): void {
  if (count < 3) return;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (let i = 0; i < count; i++) {
    minX = Math.min(minX, pos[2 * i]!);
    maxX = Math.max(maxX, pos[2 * i]!);
    minY = Math.min(minY, pos[2 * i + 1]!);
    maxY = Math.max(maxY, pos[2 * i + 1]!);
  }
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (spanX < 1 || spanY < 1) return;
  // Keep the larger span, stretch the other one up to the canvas aspect.
  const targetX = Math.max(spanX, spanY * aspect);
  const targetY = Math.max(spanY, spanX / aspect);
  const sx = Math.min(3, targetX / spanX);
  const sy = Math.min(3, targetY / spanY);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  for (let i = 0; i < count; i++) {
    pos[2 * i] = cx + (pos[2 * i]! - cx) * sx;
    pos[2 * i + 1] = cy + (pos[2 * i + 1]! - cy) * sy;
  }
}

interface FitNode {
  x: number;
  y: number;
  r: number;
  /** Width of the label at the canvas's pixel scale; 0 when the node has no label. */
  labelW: number;
}

/**
 * The zoom and offset that bring every dot and its label inside the canvas. Dots scale with the zoom, labels do
 * not, so the largest zoom is found by bisection (a fixed number of steps).
 */
export function fitBounds(
  nodes: readonly FitNode[],
  width: number,
  height: number,
  px: number,
  maxZoom = 2,
): { k: number; x: number; y: number } {
  const m = MARGIN * px;
  const gap = LABEL_GAP * px;
  const th = labelHeight(px);
  const extent = (k: number) => {
    let x0 = Infinity,
      x1 = -Infinity,
      y0 = Infinity,
      y1 = -Infinity;
    for (const n of nodes) {
      const r = n.r * k;
      x0 = Math.min(x0, n.x * k - r);
      x1 = Math.max(x1, n.x * k + r + (n.labelW > 0 ? gap + n.labelW : 0));
      y0 = Math.min(y0, n.y * k - r - (n.labelW > 0 ? th / 2 : 0));
      y1 = Math.max(y1, n.y * k + r + (n.labelW > 0 ? th / 2 : 0));
    }
    return { x0, x1, y0, y1 };
  };
  const fits = (k: number): boolean => {
    const e = extent(k);
    return e.x1 - e.x0 <= width - 2 * m && e.y1 - e.y0 <= height - 2 * m;
  };
  let lo = 0.02;
  let hi = maxZoom;
  if (fits(hi)) lo = hi;
  else {
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (fits(mid)) lo = mid;
      else hi = mid;
    }
  }
  const e = extent(lo);
  return { k: lo, x: -(e.x0 + e.x1) / 2, y: -(e.y0 + e.y1) / 2 };
}

export interface LabelNode {
  /** Dot centre and radius in canvas pixels. */
  x: number;
  y: number;
  r: number;
  name: string;
  /** Higher first: the best connected notes get the best positions. */
  rank: number;
}

/**
 * Chooses a spot for each label (right of the dot, else left, above, below; then the same with a shortened
 * name) that overlaps no dot and no label placed before it and stays inside the canvas. A label with no free
 * spot is left out; it still shows when its node is hovered or focused.
 */
export function placeLabels(
  nodes: readonly LabelNode[],
  measure: (text: string) => number,
  width: number,
  height: number,
  px: number,
  reserved: readonly Box[] = [],
): Map<number, PlacedLabel> {
  const th = labelHeight(px);
  const gap = LABEL_GAP * px;
  const dots: Box[] = nodes.map((n) => ({ x: n.x - n.r, y: n.y - n.r, w: 2 * n.r, h: 2 * n.r }));
  const placed: Box[] = [...reserved];
  const out = new Map<number, PlacedLabel>();
  const order = nodes.map((_, i) => i).sort((a, b) => nodes[b]!.rank - nodes[a]!.rank || a - b);
  for (const i of order) {
    const n = nodes[i]!;
    const variants = [n.name];
    if (n.name.length > SHORT) variants.push(shorten(n.name, SHORT));
    let done = false;
    for (const text of variants) {
      const tw = measure(text);
      const spots: Box[] = [
        { x: n.x + n.r + gap, y: n.y - th / 2, w: tw, h: th },
        { x: n.x - n.r - gap - tw, y: n.y - th / 2, w: tw, h: th },
        { x: n.x - tw / 2, y: n.y - n.r - gap - th, w: tw, h: th },
        { x: n.x - tw / 2, y: n.y + n.r + gap, w: tw, h: th },
      ];
      for (const b of spots) {
        if (b.x < 2 || b.y < 2 || b.x + b.w > width - 2 || b.y + b.h > height - 2) continue;
        if (placed.some((o) => overlaps(b, o))) continue;
        if (dots.some((d, j) => j !== i && overlaps(b, d, 1))) continue;
        placed.push(b);
        out.set(i, { text, x: b.x, y: b.y + th / 2 });
        done = true;
        break;
      }
      if (done) break;
    }
  }
  return out;
}
