// End-to-end test hook, compiled in only when the build sets VITE_E2E=1 (EditorPane imports it behind that flag),
// and even then inert unless the page set `window.__postapadE2E = true` before the app loaded (the Playwright
// suite does this with an init script). `window.__postapadEditor` exposes the exact stored text, which the DOM
// cannot show (line-ending bytes).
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
