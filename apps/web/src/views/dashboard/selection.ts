// Selection store. Placeholder: TD-05 replaces the body (nothing is ever selected yet).
/* eslint-disable @typescript-eslint/no-unused-vars -- placeholder: the owning task fills the body */
const none: readonly string[] = [];
export function getSelectedIds(): readonly string[] {
  return none;
}
export function subscribeSelection(_fn: () => void): () => void {
  return () => undefined;
}
export function clearSelection(): void {
  // TD-05
}
