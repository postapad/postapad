// End-to-end test hook. Inert unless the page set `window.__postapadE2E = true` before the app loaded (the
// Playwright suite does this with an init script); then `window.__postapadEditor` exposes the exact stored text,
// which the DOM cannot show (line-ending bytes). Exposes nothing a script on the page could not already reach.
import type { EditorAdapter } from "./adapter";

interface E2EWindow {
  __postapadE2E?: boolean;
  __postapadEditor?: Pick<EditorAdapter, "getValue" | "setValue" | "getMode" | "getSelection"> & {
    setSelection(from: number, to?: number): void;
  };
}

export function installTestHook(ed: EditorAdapter): void {
  const w = globalThis as E2EWindow;
  if (w.__postapadE2E !== true) return;
  w.__postapadEditor = {
    getValue: () => ed.getValue(),
    setValue: (text) => ed.setValue(text),
    getMode: () => ed.getMode(),
    getSelection: () => ed.getSelection(),
    setSelection: (from, to) => ed.setSelection(from, to),
  };
}
