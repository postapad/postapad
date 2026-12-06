// "Check vault": the storage engine reads every file of the vault folder and lists what it finds wrong. Read-only.
import { useEffect, useState } from "preact/hooks";
import { SidecarBackend, type VerifyReport } from "@postapad/sidecar-client";
import { getBackend } from "../notes/store";

export type CheckState =
  | { readonly phase: "closed" }
  | { readonly phase: "running"; readonly handled: number; readonly total: number }
  | { readonly phase: "done"; readonly report: VerifyReport }
  | { readonly phase: "failed" };

let state: CheckState = { phase: "closed" };
let abort: AbortController | null = null;
const listeners = new Set<() => void>();
const set = (s: CheckState): void => {
  state = s;
  for (const fn of [...listeners]) fn();
};

export const checkState = (): CheckState => state;
export function useCheckState(): CheckState {
  const [s, setS] = useState(state);
  useEffect(() => {
    const fn = (): void => setS(state);
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return s;
}

/** Runs the check on the open vault; the dialog shows progress, then the report. */
export async function runVaultCheck(): Promise<void> {
  if (state.phase === "running") return;
  let backend: unknown;
  try {
    backend = getBackend();
  } catch {
    set({ phase: "failed" });
    return;
  }
  if (!(backend instanceof SidecarBackend)) {
    set({ phase: "failed" });
    return;
  }
  const mine = new AbortController();
  abort = mine;
  set({ phase: "running", handled: 0, total: 0 });
  try {
    const report = await backend.verify({
      signal: mine.signal,
      onProgress: (handled, total) => {
        if (!mine.signal.aborted) set({ phase: "running", handled, total });
      },
    });
    if (!mine.signal.aborted) set({ phase: "done", report });
  } catch {
    if (!mine.signal.aborted) set({ phase: "failed" });
  } finally {
    if (abort === mine) abort = null;
  }
}

/** Closes the dialog; a check still running is cancelled. */
export function closeVaultCheck(): void {
  abort?.abort();
  abort = null;
  set({ phase: "closed" });
}

/** The problems of a report as plain lines (kind, optional file, message), most specific first. */
export function reportLines(
  r: VerifyReport,
): { kind: string; path: string | null; message: string }[] {
  return r.problems.map((p) => ({ kind: p.kind, path: p.path, message: p.message }));
}
