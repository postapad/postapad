// Whether the properties panel is shown. In memory only: the panel starts hidden.
let visible = false;
const listeners = new Set<() => void>();

export const isPropertiesVisible = (): boolean => visible;
export function subscribeProperties(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
export function setPropertiesVisible(v: boolean): void {
  if (v === visible) return;
  visible = v;
  listeners.forEach((fn) => fn());
}
export const toggleProperties = (): void => setPropertiesVisible(!visible);
