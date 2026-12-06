// Whether this device gets the board: a wide window with a fine pointer. Decided by media queries (width and
// pointer type), never by the user agent. The board is hidden otherwise; nothing is lost (positions stay).
// One shared store serves every component: a single MediaQueryList plus a window "resize" listener as a fallback
// (some engines coalesce or drop media-query change events when the window is resized quickly). Each notification
// re-reads the query, so subscribers only re-render when the answer actually changed.
import { useEffect, useState } from "preact/hooks";

export const BOARD_QUERY = "(min-width: 900px) and (pointer: fine)";

const listeners = new Set<() => void>();
let list: MediaQueryList | null = null;
let seen = false;

function read(): boolean {
  return typeof matchMedia === "function" ? matchMedia(BOARD_QUERY).matches : false;
}

function refresh(): void {
  const now = read();
  if (now === seen) return;
  seen = now;
  for (const fn of [...listeners]) fn();
}

function attach(): void {
  seen = read();
  if (typeof matchMedia === "function") {
    list = matchMedia(BOARD_QUERY);
    list.addEventListener("change", refresh);
  }
  if (typeof window !== "undefined") window.addEventListener("resize", refresh);
}

function detach(): void {
  list?.removeEventListener("change", refresh);
  list = null;
  if (typeof window !== "undefined") window.removeEventListener("resize", refresh);
}

/** Always the live answer (not a cached one), so commands and menus never see a stale value. */
export function boardAvailable(): boolean {
  return read();
}

export function subscribeBoardAvailable(fn: () => void): () => void {
  if (listeners.size === 0) attach();
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) detach();
  };
}

export function useBoardAvailable(): boolean {
  const [, set] = useState(0);
  useEffect(() => subscribeBoardAvailable(() => set((n) => n + 1)), []);
  return boardAvailable();
}
