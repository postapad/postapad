// Lets a note row or a command ask for the colour and shape dialog, which is mounted once in the sidebar.
import type { NoteColor, NoteShape } from "@postapad/core";

export interface NoteStyleRequest {
  id: string;
  color: NoteColor;
  shape: NoteShape;
  opener: HTMLElement | null;
}

let listener: ((r: NoteStyleRequest) => void) | null = null;

export function onNoteStyleRequest(fn: ((r: NoteStyleRequest) => void) | null): void {
  listener = fn;
}
export function requestNoteStyle(r: NoteStyleRequest): void {
  listener?.(r);
}
