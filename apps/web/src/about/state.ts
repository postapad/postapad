// Open flag of the About dialog (not persisted).
import { useEffect, useState } from "preact/hooks";

let open = false;
const listeners = new Set<() => void>();

export function setAboutOpen(v: boolean): void {
  if (open === v) return;
  open = v;
  for (const fn of [...listeners]) fn();
}

export function useAboutOpen(): boolean {
  const [v, setV] = useState(open);
  useEffect(() => {
    const fn = (): void => setV(open);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
