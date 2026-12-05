// The drag payload of a note dragged out of the sidebar: the note's id under a custom type. Groups, the editor (link
// drop) and the board read it; nothing outside the app does.
export const NOTE_MIME = "application/x-postapad-note";

/** The drag carries a note from the sidebar. */
export const hasNoteDrag = (e: DragEvent): boolean =>
  !!e.dataTransfer?.types?.includes(NOTE_MIME);
