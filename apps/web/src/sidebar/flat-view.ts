// "Hide groups" (the flat list): the note list alone, every note (grouped ones too) in one list with its group
// name on each row, without the group tree above it. A per-device view choice, kept in localStorage.
import { useEffect, useState } from "preact/hooks";
import { names } from "../profiles/active";

export interface FlatChoice {
  is(): boolean;
  set(on: boolean): void;
  use(): boolean;
}

/** One flat-list choice kept under a localStorage key (the sidebar and the groups window each have their own). */
export function createFlatChoice(key: string): FlatChoice {
  let flat = false;
  try {
    flat = localStorage.getItem(key) === "1";
  } catch {
    /* storage blocked: the choice lasts for this session only */
  }
  const listeners = new Set<() => void>();
  return {
    is: () => flat,
    set(on) {
      if (on === flat) return;
      flat = on;
      try {
        localStorage.setItem(key, on ? "1" : "0");
      } catch {
        /* ignore */
      }
      listeners.forEach((fn) => fn());
    },
    use() {
      const [, bump] = useState(0);
      useEffect(() => {
        const fn = () => bump((n) => n + 1);
        listeners.add(fn);
        return () => void listeners.delete(fn);
      }, []);
      return flat;
    },
  };
}

const sidebarChoice = createFlatChoice(names().sidebarFlat);
export const isFlat = (): boolean => sidebarChoice.is();
export const setFlat = (on: boolean): void => sidebarChoice.set(on);
export const useFlat = (): boolean => sidebarChoice.use();
