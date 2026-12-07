// Whether this device gets the board: a wide window with a fine pointer. Decided by media queries (width and
// pointer type), never by the user agent. The board is hidden otherwise; nothing is lost (positions stay).
// One shared store serves every component: a single MediaQueryList plus a window "resize" listener as a fallback
// (some engines coalesce or drop media-query change events when the window is resized quickly). The store keeps no
// answer of its own: every event is passed on, and each subscriber compares the live answer with the one it
// rendered. A cached answer in the store went stale when a component re-rendered for another reason in between.
import { useEffect, useRef, useState } from "preact/hooks";

export const BOARD_QUERY = "(min-width: 900px) and (pointer: fine)";
// The demo is framed in a narrow column of a web page: the board is offered there too (a fine pointer is enough).
const QUERY = import.meta.env.VITE_DEMO === "1" ? "(pointer: fine)" : BOARD_QUERY;

const listeners = new Set<() => void>();
let list: MediaQueryList | null = null;

function read(): boolean {
  return typeof matchMedia === "function" ? matchMedia(QUERY).matches : false;
}

function refresh(): void {
  for (const fn of [...listeners]) fn();
}

function attach(): void {
  if (typeof matchMedia === "function") {
    list = matchMedia(QUERY);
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
  const now = boardAvailable();
  const rendered = useRef(now);
  rendered.current = now;
  useEffect(() => {
    const check = () => {
      if (boardAvailable() !== rendered.current) set((n) => n + 1);
    };
    const off = subscribeBoardAvailable(check);
    check(); // a change between the render and this subscription
    return off;
  }, []);
  return now;
}
