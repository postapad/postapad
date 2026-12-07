// Lets any part of the app open the sync report or the conflict view (both are mounted once in the shell).
export interface ConflictRequest {
  /** The `Conflict:` note. */
  conflictId: string;
  opener: HTMLElement | null;
}

let reportListener: (() => void) | null = null;
let conflictListener: ((r: ConflictRequest) => void) | null = null;

export function onSyncReportRequest(fn: (() => void) | null): void {
  reportListener = fn;
}
export function onConflictRequest(fn: ((r: ConflictRequest) => void) | null): void {
  conflictListener = fn;
}
export const requestSyncReport = (): void => reportListener?.();
export const requestConflict = (r: ConflictRequest): void => conflictListener?.(r);
