// Whether the backlinks panel is shown. In memory only: the panel starts hidden.
let visible = false;
const listeners = new Set<() => void>();

export const isBacklinksVisible = (): boolean => visible;
export function subscribeBacklinksPanel(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function setBacklinksVisible(v: boolean): void {
  if (v === visible) return;
  visible = v;
  listeners.forEach((fn) => fn());
}
export const toggleBacklinks = (): void => setBacklinksVisible(!visible);
