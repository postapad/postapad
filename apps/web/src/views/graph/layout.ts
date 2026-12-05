// Force-directed layout, DOM-free and incremental: `step` runs a bounded number of iterations so the caller
// can spread the work over idle time instead of freezing the page. Repulsion uses a uniform grid, so one
// iteration costs about O(nodes + edges) rather than O(nodes^2).
import type { GraphModel } from "./model";

export interface Layout {
  /** x, y per node, interleaved. */
  readonly pos: Float64Array;
  /** Remaining "heat"; below `SETTLED` the layout no longer moves visibly. */
  energy: number;
  iterations: number;
}

export const SETTLED = 0.02;
const REPEL_RADIUS = 60;

/** Deterministic pseudo random numbers (the same notes start in the same place). */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s / 4294967296;
  };
}

export function initLayout(model: GraphModel, seed = 7): Layout {
  const n = model.nodes.length;
  const pos = new Float64Array(n * 2);
  const rand = rng(seed);
  const radius = 30 * Math.sqrt(n + 1);
  for (let i = 0; i < n; i++) {
    const a = rand() * Math.PI * 2;
    const r = radius * Math.sqrt(rand());
    pos[2 * i] = Math.cos(a) * r;
    pos[2 * i + 1] = Math.sin(a) * r;
  }
  return { pos, energy: Infinity, iterations: 0 };
}

/** Runs up to `count` iterations; returns the layout's remaining energy. */
export function stepLayout(model: GraphModel, layout: Layout, count: number): number {
  const n = model.nodes.length;
  const { pos } = layout;
  if (n === 0) return (layout.energy = 0);
  const fx = new Float64Array(n);
  const fy = new Float64Array(n);
  const edgeLen = 40;
  for (let it = 0; it < count; it++) {
    fx.fill(0);
    fy.fill(0);
    // Repulsion between near neighbours, found through a grid of REPEL_RADIUS cells.
    const cells = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const cx = Math.floor(pos[2 * i]! / REPEL_RADIUS);
      const cy = Math.floor(pos[2 * i + 1]! / REPEL_RADIUS);
      const key = cx * 100003 + cy;
      const cell = cells.get(key);
      if (cell) cell.push(i);
      else cells.set(key, [i]);
    }
    for (let i = 0; i < n; i++) {
      const x = pos[2 * i]!;
      const y = pos[2 * i + 1]!;
      const cx = Math.floor(x / REPEL_RADIUS);
      const cy = Math.floor(y / REPEL_RADIUS);
      for (let gx = cx - 1; gx <= cx + 1; gx++) {
        for (let gy = cy - 1; gy <= cy + 1; gy++) {
          const cell = cells.get(gx * 100003 + gy);
          if (!cell) continue;
          for (const j of cell) {
            if (j <= i) continue;
            let dx = x - pos[2 * j]!;
            let dy = y - pos[2 * j + 1]!;
            let d2 = dx * dx + dy * dy;
            if (d2 >= REPEL_RADIUS * REPEL_RADIUS) continue;
            if (d2 < 0.01) {
              dx = (i % 2 ? 1 : -1) * 0.1;
              dy = (j % 2 ? 1 : -1) * 0.1;
              d2 = dx * dx + dy * dy;
            }
            const d = Math.sqrt(d2);
            const f = (REPEL_RADIUS - d) / REPEL_RADIUS;
            const ux = (dx / d) * f * 12;
            const uy = (dy / d) * f * 12;
            fx[i]! += ux;
            fy[i]! += uy;
            fx[j]! -= ux;
            fy[j]! -= uy;
          }
        }
      }
    }
    // Springs along the edges.
    for (const e of model.edges) {
      const dx = pos[2 * e.to]! - pos[2 * e.from]!;
      const dy = pos[2 * e.to + 1]! - pos[2 * e.from + 1]!;
      const d = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const f = (d - edgeLen) * 0.04;
      const ux = (dx / d) * f;
      const uy = (dy / d) * f;
      fx[e.from]! += ux;
      fy[e.from]! += uy;
      fx[e.to]! -= ux;
      fy[e.to]! -= uy;
    }
    // Gravity keeps unconnected notes near the middle; the step shrinks as the layout cools.
    const cool = Math.max(0.05, 1 - (layout.iterations + it) / 300);
    let moved = 0;
    for (let i = 0; i < n; i++) {
      let ax = fx[i]! - pos[2 * i]! * 0.01;
      let ay = fy[i]! - pos[2 * i + 1]! * 0.01;
      const m = Math.hypot(ax, ay);
      const cap = 8 * cool;
      if (m > cap) {
        ax = (ax / m) * cap;
        ay = (ay / m) * cap;
      }
      pos[2 * i]! += ax;
      pos[2 * i + 1]! += ay;
      moved += Math.abs(ax) + Math.abs(ay);
    }
    layout.energy = moved / n;
  }
  layout.iterations += count;
  return layout.energy;
}
