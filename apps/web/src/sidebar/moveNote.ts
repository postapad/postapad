// Lets a note row ask for the "Move to group..." dialog, which is mounted once in the sidebar.
export interface MoveNoteRequest {
  id: string;
  group: string;
  /** Several notes at once (the picked ones); `id` is one of them. */
  ids?: readonly string[];
  opener: HTMLElement | null;
}

let listener: ((r: MoveNoteRequest) => void) | null = null;

export function onMoveNoteRequest(fn: ((r: MoveNoteRequest) => void) | null): void {
  listener = fn;
}
export function requestMoveNote(r: MoveNoteRequest): void {
  listener?.(r);
}
