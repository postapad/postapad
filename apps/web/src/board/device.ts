// Whether this device gets the board: a wide window with a fine pointer. Decided by media queries (width and
// pointer type), never by the user agent. The board is hidden otherwise; nothing is lost (positions stay).
import { useEffect, useState } from "preact/hooks";

export const BOARD_QUERY = "(min-width: 900px) and (pointer: fine)";

export function boardAvailable(): boolean {
  return typeof matchMedia === "function" ? matchMedia(BOARD_QUERY).matches : false;
}

export function subscribeBoardAvailable(fn: () => void): () => void {
  if (typeof matchMedia !== "function") return () => undefined;
  const mq = matchMedia(BOARD_QUERY);
  mq.addEventListener("change", fn);
  return () => mq.removeEventListener("change", fn);
}

export function useBoardAvailable(): boolean {
  const [, set] = useState(0);
  useEffect(() => subscribeBoardAvailable(() => set((n) => n + 1)), []);
  return boardAvailable();
}
