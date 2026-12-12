// How block note embeds are drawn right now: as a box showing the other note ("inline") or as a one-line link
// ("link"). A view choice of this device (settings `noteEmbedDisplay`), installed by the editor pane; it never changes
// the note text. The editor module reads it here instead of importing the settings store.
export type NoteEmbedDisplay = "inline" | "link";

let current: NoteEmbedDisplay = "inline";

export const getNoteEmbedDisplay = (): NoteEmbedDisplay => current;

export function setNoteEmbedDisplay(mode: NoteEmbedDisplay): void {
  current = mode;
}
