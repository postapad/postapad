// Browser-test builds only (VITE_E2E=1, imported behind that flag by main.tsx), and inert unless the page set
// `window.__postapadE2E = true`: lets a test shorten the idle time of automatic snapshots.
import { pendingAutoSnapshots, setIdleMsForTests } from "./state";

interface E2EWindow {
  __postapadE2E?: boolean;
  __postapadRevisions?: { setIdleMs(ms: number): void; pending(): string[] };
}

export function installRevisionTestHook(): void {
  const w = globalThis as E2EWindow;
  if (w.__postapadE2E !== true) return;
  w.__postapadRevisions = { setIdleMs: setIdleMsForTests, pending: pendingAutoSnapshots };
}
