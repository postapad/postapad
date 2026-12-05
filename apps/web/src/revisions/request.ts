// Lets a command ask for the history dialog of a note, which is mounted once in the shell.
export interface HistoryRequest {
  id: string;
  opener: HTMLElement | null;
}

let listener: ((r: HistoryRequest) => void) | null = null;

export function onHistoryRequest(fn: ((r: HistoryRequest) => void) | null): void {
  listener = fn;
}
export function requestHistory(r: HistoryRequest): void {
  listener?.(r);
}
