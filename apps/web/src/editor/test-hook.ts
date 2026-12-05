// End-to-end test hook, compiled in only when the build sets VITE_E2E=1 (EditorPane imports it behind that flag),
// and even then inert unless the page set `window.__postapadE2E = true` before the app loaded (the Playwright
// suite does this with an init script). `window.__postapadEditor` exposes the exact stored text, which the DOM
// cannot show (line-ending bytes).
import type { EditorAdapter } from "./adapter";
import { splitForEditor } from "./note-split";

interface E2EWindow {
  __postapadE2E?: boolean;
  __postapadEditor?: Pick<EditorAdapter, "getValue" | "setValue" | "getMode" | "getSelection"> & {
    setSelection(from: number, to?: number): void;
  };
}

export function installTestHook(ed: EditorAdapter): void {
  const w = globalThis as E2EWindow;
  if (w.__postapadE2E !== true) return;
  // The editor shows the whole note, frontmatter included (locked). The tests work on the body: values and
  // offsets are relative to where the body starts.
  const prefix = () => splitForEditor(ed.getValue()).prefix;
  const base = () => splitForEditor(ed.getLineView()).prefix.length;
  w.__postapadEditor = {
    getValue: () => splitForEditor(ed.getValue()).body,
    setValue: (text) => {
      const p = prefix();
      ed.setValue(p + text);
      ed.setLockedPrefix(p);
    },
    getMode: () => ed.getMode(),
    getSelection: () => {
      const s = ed.getSelection();
      return { from: s.from - base(), to: s.to - base() };
    },
    setSelection: (from, to) => ed.setSelection(from + base(), (to ?? from) + base()),
  };
}
