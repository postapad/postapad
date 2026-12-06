// Spring curves for content motion in the cubical style. A damped spring is sampled into a CSS `linear()` easing,
// so Web Animations (FLIP rows, enter motion) share one curve with the CSS transitions in
// styles/cubical-motion-content.css. Pure and DOM-free; the CSS file carries the same curves as literals.

export interface Spring {
  /** Damping ratio, 0 < damping < 1 (lower = more bounce). */
  damping: number;
  /** Natural frequency in radians per unit of normalized time (higher = settles sooner). */
  omega: number;
}

/** Calm spring: about 2 % overshoot, settled by the end. Rows gliding, stickers settling, panels. */
export const SOFT: Spring = { damping: 0.78, omega: 7.5 };
/** Lively spring: about 16 % overshoot. Small things that pop: a check mark, a pin. */
export const POP: Spring = { damping: 0.5, omega: 11 };

/** Position of a unit spring released at 0 towards 1, at normalized time `t` (0..1); exactly 0 and 1 at the ends. */
export function springAt(t: number, s: Spring): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const wd = s.omega * Math.sqrt(1 - s.damping * s.damping);
  const decay = Math.exp(-s.damping * s.omega * t);
  return 1 - decay * (Math.cos(wd * t) + ((s.damping * s.omega) / wd) * Math.sin(wd * t));
}

/** A CSS `linear()` easing that follows the spring through `points` + 1 evenly spaced samples. */
export function springEasing(s: Spring, points = 24): string {
  const out: string[] = [];
  for (let i = 0; i <= points; i++)
    out.push(String(Math.round(springAt(i / points, s) * 1000) / 1000));
  return `linear(${out.join(", ")})`;
}

/** Highest value the spring reaches (1 + overshoot), sampled. */
export function springPeak(s: Spring, samples = 400): number {
  let peak = 0;
  for (let i = 0; i <= samples; i++) peak = Math.max(peak, springAt(i / samples, s));
  return peak;
}
