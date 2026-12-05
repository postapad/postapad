// Lets a note row (in the list or in the group tree) ask for its context menu, which is mounted once in the
// sidebar.
export interface NoteMenuRequest {
  id: string;
  /** The group the note is in (`""` = none). */
  group: string;
  readOnly: boolean;
  x: number;
  y: number;
  opener: HTMLElement | null;
}

let listener: ((r: NoteMenuRequest) => void) | null = null;

export function onNoteMenuRequest(fn: ((r: NoteMenuRequest) => void) | null): void {
  listener = fn;
}
export function requestNoteMenu(r: NoteMenuRequest): void {
  listener?.(r);
}
