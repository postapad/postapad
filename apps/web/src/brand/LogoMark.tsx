import { LOGO_COLORS, LOGO_SHAPES } from "./logo-geometry";

/** The app logo (rounded tile with the pad-of-notes mark). Decorative: the app name next to it is the accessible text. */
export function LogoMark({ size = 20, class: cls }: { size?: number; class?: string }) {
  const { note, sheet, fold, letter, letterWidth, markTransform, tileRadius } = LOGO_SHAPES;
  const c = LOGO_COLORS;
  return (
    <svg
      class={cls ? `logo-mark ${cls}` : "logo-mark"}
      viewBox="0 0 512 512"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
      data-testid="logo-mark"
    >
      <rect width="512" height="512" rx={tileRadius} fill={c.tile} />
      <g transform={markTransform}>
        <rect
          x={note.x}
          y={note.y}
          width={note.size}
          height={note.size}
          rx={note.radius}
          fill={c.accent}
          transform={note.transform}
        />
        <path d={sheet} fill={c.sheet} />
        <path d={fold} fill={c.fold} />
        <path
          d={letter}
          fill="none"
          stroke={c.tile}
          stroke-width={letterWidth}
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      </g>
    </svg>
  );
}
