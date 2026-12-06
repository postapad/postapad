// Sparkline: 56 x 18 inline SVG, one polyline, no axes. The number beside it is the accessible value.
import type { JSX } from "preact";

const W = 56;
const H = 18;
const PAD = 2;

export function sparklinePoints(values: readonly number[]): string {
  const max = Math.max(0, ...values);
  const n = values.length;
  return values
    .map((v, i) => {
      const x = n <= 1 ? W / 2 : PAD + (i * (W - 2 * PAD)) / (n - 1);
      const y = max === 0 ? H - PAD : H - PAD - (v / max) * (H - 2 * PAD);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

export function Sparkline(p: { values: readonly number[] }): JSX.Element | null {
  const flat = p.values.every((v) => v === 0);
  return (
    <svg
      class="dash-spark"
      data-flat={flat ? "true" : "false"}
      width={W}
      height={H}
      viewBox={`0 0 ${W} ${H}`}
      aria-hidden="true"
      focusable="false"
    >
      <polyline
        points={sparklinePoints(p.values)}
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}
