// Browser-test builds only (VITE_E2E=1, imported behind that flag by main.tsx), and inert unless the page set
// `window.__postapadE2E = true`: lets a test shorten the idle time of automatic snapshots, and save a snapshot with
// given authors (what a live session's hub records; nothing in this app writes authors yet).
import type { RevisionAuthor } from "@postapad/core";
import { pendingAutoSnapshots, revisionBackend, setIdleMsForTests } from "./state";

interface E2EWindow {
  __postapadE2E?: boolean;
  __postapadRevisions?: {
    setIdleMs(ms: number): void;
    pending(): string[];
    /** Saves a manual snapshot of the stored note with `authors`; resolves with whether a new one was made. */
    saveWithAuthors(noteId: string, authors: readonly RevisionAuthor[]): Promise<boolean>;
  };
}

async function saveWithAuthors(
  noteId: string,
  authors: readonly RevisionAuthor[],
): Promise<boolean> {
  const b = revisionBackend();
  if (!b) throw new Error("no revision history in this storage");
  const r = await b.saveRevision(noteId, { reason: "manual", authors });
  return r.created;
}

export function installRevisionTestHook(): void {
  const w = globalThis as E2EWindow;
  if (w.__postapadE2E !== true) return;
  w.__postapadRevisions = {
    setIdleMs: setIdleMsForTests,
    pending: pendingAutoSnapshots,
    saveWithAuthors,
  };
}
