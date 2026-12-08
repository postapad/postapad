// Lets a command ask for the history dialog of a note, which is mounted once in the shell.
export interface HistoryRequest {
  /** The note, or `null` for the whole-vault view (verification only). */
  id: string | null;
  opener: HTMLElement | null;
}

let listener: ((r: HistoryRequest) => void) | null = null;

export function onHistoryRequest(fn: ((r: HistoryRequest) => void) | null): void {
  listener = fn;
}
export function requestHistory(r: HistoryRequest): void {
  listener?.(r);
}
