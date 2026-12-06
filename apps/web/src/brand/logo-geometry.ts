// The single source of the logo geometry (512 grid). apps/web/scripts/gen-icons.mjs imports this file to write
// icon.svg, the PNGs and icon.ico; <LogoMark> renders the same data inline. Keep it plain constants (no imports,
// no type-only syntax beyond `as const`) so Node can load it directly.

export const LOGO_COLORS = {
  tile: "#2e333a", // --gray-800
  sheet: "#f7f8fa", // --gray-50
  accent: "#2563eb", // --accent-solid (default blue)
  fold: "#b9c1cc", // the curled corner's underside
} as const;

/** A pad of notes: a tilted accent note behind a sheet with a curled bottom-right corner and a rounded "P". */
export const LOGO_SHAPES = {
  tileRadius: 96,
  /** Shifts the whole pad so it is optically centred in the tile. */
  markTransform: "translate(-14 10)",
  note: { x: 150, y: 98, size: 256, radius: 28, transform: "rotate(9 278 226)" },
  sheet: "M154 150H358a26 26 0 0 1 26 26V330L308 406H154a26 26 0 0 1-26-26V176a26 26 0 0 1 26-26Z",
  fold: "M384 330L308 406V352a22 22 0 0 1 22-22Z",
  letter: "M216 362V218H268a38 38 0 0 1 0 76H216",
  letterWidth: 36,
} as const;

/** The mark (note, sheet, fold, letter) as an SVG fragment string, for generated files only. */
export function logoMarkSvg(): string {
  const { note, sheet, fold, letter, letterWidth, markTransform } = LOGO_SHAPES;
  const c = LOGO_COLORS;
  return `<g transform="${markTransform}">
  <rect x="${note.x}" y="${note.y}" width="${note.size}" height="${note.size}" rx="${note.radius}" fill="${c.accent}" transform="${note.transform}"/>
  <path d="${sheet}" fill="${c.sheet}"/>
  <path d="${fold}" fill="${c.fold}"/>
  <path d="${letter}" fill="none" stroke="${c.tile}" stroke-width="${letterWidth}" stroke-linecap="round" stroke-linejoin="round"/>
</g>`;
}
