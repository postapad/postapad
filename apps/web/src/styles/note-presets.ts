// Preset ids for note colour and shape. The CSS side lives in tokens-note.css (one --note-color-<id>-bg/-text/-border
// set per colour, one --note-shape-<id>-radius per shape). The lists come from packages/core, so the UI and the
// stored frontmatter cannot drift from the tokens. Scripts/check-contrast.mjs covers every id listed here.
import { DEFAULT_NOTE_COLOR, DEFAULT_NOTE_SHAPE, NOTE_COLORS, NOTE_SHAPES } from "@postapad/core";
import type { NoteColor, NoteShape } from "@postapad/core";

export const NOTE_COLOR_PRESET_IDS: readonly NoteColor[] = NOTE_COLORS;
export const NOTE_SHAPE_PRESET_IDS: readonly NoteShape[] = NOTE_SHAPES;
export { DEFAULT_NOTE_COLOR, DEFAULT_NOTE_SHAPE };

/** CSS custom property names for one colour preset (kept here so the UI never builds them by hand). */
export function noteColorVars(id: NoteColor): { bg: string; text: string; border: string } {
  return {
    bg: `--note-color-${id}-bg`,
    text: `--note-color-${id}-text`,
    border: `--note-color-${id}-border`,
  };
}

/** CSS custom property name for one shape preset's radius. */
export function noteShapeVar(id: NoteShape): string {
  return `--note-shape-${id}-radius`;
}
