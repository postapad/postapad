// The colour swatch of a note in the list: filled with the colour, outlined, and drawn in the note's shape, so
// colour is never the only signal. It carries the colour and shape names as its accessible name.
import type { NoteColor, NoteShape } from "@postapad/core";
import { noteColorVars, noteShapeVar } from "../styles/note-presets";
import { colorName, shapeName, styleLabel } from "./names";
import "./note-style.css";

export function Swatch({ color, shape }: { color: NoteColor; shape: NoteShape }) {
  const v = noteColorVars(color);
  return (
    <span
      class="note-swatch"
      data-color={color}
      data-shape={shape}
      aria-hidden="true"
      style={{
        background: `var(${v.bg})`,
        borderColor: `var(${v.border})`,
        borderRadius: `var(${noteShapeVar(shape)})`,
      }}
    />
  );
}

export function NoteBadge({ color, shape }: { color: NoteColor; shape: NoteShape }) {
  return (
    <span
      class="note-badge"
      data-testid="note-badge"
      role="img"
      aria-label={styleLabel({ color, shape })}
      title={styleLabel({ color, shape })}
      data-color={color}
      data-shape={shape}
    >
      <Swatch color={color} shape={shape} />
    </span>
  );
}

export { colorName, shapeName };
