// Whether the outline panel is shown. In memory only: the panel starts hidden.
let visible = false;
const listeners = new Set<() => void>();

export const isOutlineVisible = (): boolean => visible;
export function subscribeOutlinePanel(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function setOutlineVisible(v: boolean): void {
  if (v === visible) return;
  visible = v;
  listeners.forEach((fn) => fn());
}
export const toggleOutline = (): void => setOutlineVisible(!visible);
