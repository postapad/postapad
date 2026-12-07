// Lets the Trash view (a note row, or "Empty trash") ask for the "delete permanently" confirmation, which is
// mounted once in the sidebar. Nothing is deleted before the owner confirms there (data safety: only this
// explicit action removes a note for good).
export interface PurgeRequest {
  /** The trashed notes that would be deleted. */
  ids: readonly string[];
  /** How many of `ids` the Trash list does not show now (a filter or search is on): the text says so. */
  hidden?: number;
  opener: HTMLElement | null;
}

let listener: ((r: PurgeRequest) => void) | null = null;

export function onPurgeRequest(fn: ((r: PurgeRequest) => void) | null): void {
  listener = fn;
}
export function requestPurge(r: PurgeRequest): void {
  if (r.ids.length > 0) listener?.(r);
}
