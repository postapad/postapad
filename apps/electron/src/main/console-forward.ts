// Renderer console messages for main.log: warnings and errors of an app window's main frame only. The message text is
// never kept (it can carry what the user wrote): only the error class, the source file name and the line. Pure and
// unit-tested.
import type { LogFields } from "./log";

/** "Uncaught TypeError: x" -> "TypeError"; anything else -> "console". */
export function errorClassOf(message: string): string {
  const m = /^(?:Uncaught\s+)?([A-Z][A-Za-z]{0,40}Error)\b/.exec(message);
  return m?.[1] ?? "console";
}

export function consoleRecord(
  level: string,
  message: string,
  sourceId: string,
  line: number,
): { event: "renderer-warning" | "renderer-error"; fields: LogFields } | null {
  if (level !== "warning" && level !== "error") return null;
  const source = (sourceId.split("?")[0] ?? "").split(/[\\/]/).pop() ?? "";
  return {
    event: level === "error" ? "renderer-error" : "renderer-warning",
    fields: { class: errorClassOf(message), source: source.slice(0, 80), line },
  };
}

/** Whether a console message came from the window's main frame (a missing frame, e.g. one that went away, is not). */
export function fromMainFrame(frame: { parent: unknown } | null | undefined): boolean {
  return frame != null && frame.parent === null;
}

/**
 * A per-window flood guard that counts instead of timing: the first `first` messages of a window pass, after that one in
 * `every`. Order never depends on a clock.
 */
export function createConsoleLimiter(first = 50, every = 20) {
  const counts = new Map<number, number>();
  return {
    allow(windowId: number): boolean {
      const n = (counts.get(windowId) ?? 0) + 1;
      counts.set(windowId, n);
      return n <= first || n % every === 0;
    },
    forget(windowId: number): void {
      counts.delete(windowId);
    },
  };
}
