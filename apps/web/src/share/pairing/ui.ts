// Open state of the "Pair a device" dialog (not persisted).
import { useEffect, useState } from "preact/hooks";

export type PairMode = "menu" | "show-code" | "enter-code" | "show-invite" | "scan" | "mutual";

interface State {
  open: boolean;
  mode: PairMode;
}

let state: State = { open: false, mode: "menu" };
const listeners = new Set<() => void>();

function set(next: State): void {
  if (next.open === state.open && next.mode === state.mode) return;
  state = next;
  for (const fn of [...listeners]) fn();
}

export const openPairing = (mode: PairMode = "menu"): void => set({ open: true, mode });
export const closePairing = (): void => set({ open: false, mode: "menu" });
export const setPairMode = (mode: PairMode): void => set({ open: state.open, mode });

export function usePairingState(): State {
  const [v, setV] = useState(state);
  useEffect(() => {
    const fn = (): void => setV(state);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
