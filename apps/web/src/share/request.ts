// Lets menus and commands ask for the share dialog, which is mounted once in the shell.
import type { ShareScope } from "./plan";

export interface ShareRequest {
  /** Scope to start with; `current` when a note id is given, else the open note (or all notes when none is open). */
  scope?: ShareScope;
  /** The note a note menu was opened for. */
  noteId?: string;
  /** The group to start with when `scope` is `group`. */
  group?: string;
  opener?: HTMLElement | null;
}

let listener: ((r: ShareRequest) => void) | null = null;

export function onShareRequest(fn: ((r: ShareRequest) => void) | null): void {
  listener = fn;
}
export function requestShare(r: ShareRequest = {}): void {
  listener?.(r);
}
