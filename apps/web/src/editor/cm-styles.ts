// CodeMirror's own CSS under the app's strict Content-Security-Policy (style-src 'self', no 'unsafe-inline').
//
// CodeMirror injects its base theme through style-mod. For a Document root style-mod writes an inline <style>
// element, which that policy blocks (and reports as a violation). Constructable stylesheets
// (`new CSSStyleSheet()` + `document.adoptedStyleSheets`) are not inline styles and are not blocked, so this
// module replaces StyleModule.mount with an equivalent that keeps the same module order and writes the rules to
// one adopted sheet. The rules are wrapped in a cascade layer so the app's own (unlayered) editor.css always wins
// over the base theme, as it would with style-mod's default "<style> first in <head>" placement.
// The CSP itself is unchanged. Must be imported before the first EditorView is created (cm-editor.ts does).
// Fallback: without adoptedStyleSheets support the original mount runs (the browser then blocks those styles).
import { StyleModule } from "style-mod";

const LAYER = "codemirror";

type MountFn = typeof StyleModule.mount;
const originalMount: MountFn = StyleModule.mount.bind(StyleModule);

interface SheetState {
  sheet: CSSStyleSheet;
  modules: StyleModule[];
}
const states = new WeakMap<Document, SheetState>();

/** Insert `modules` into `list` keeping style-mod's ordering rule (later modules take precedence). */
export function mergeModuleOrder<T>(list: T[], modules: readonly T[]): boolean {
  let changed = false;
  let j = 0;
  for (const mod of modules) {
    let index = list.indexOf(mod);
    if (index > -1 && index < j) {
      // Ordering conflict: move the module to its new place.
      list.splice(index, 1);
      j--;
      index = -1;
      changed = true;
    }
    if (index === -1) {
      list.splice(j++, 0, mod);
      changed = true;
    } else {
      j = index + 1;
    }
  }
  return changed;
}

function supportsAdopted(doc: Document): boolean {
  return (
    "adoptedStyleSheets" in doc &&
    typeof doc.defaultView?.CSSStyleSheet === "function" &&
    "replaceSync" in doc.defaultView.CSSStyleSheet.prototype
  );
}

function adoptedMount(
  root: Document | ShadowRoot,
  modules: StyleModule | readonly StyleModule[],
  options?: { nonce?: string },
): void {
  const doc = root instanceof Document ? root : null;
  if (!doc || !supportsAdopted(doc)) {
    originalMount(root, modules as StyleModule | StyleModule[], options);
    return;
  }
  let st = states.get(doc);
  if (!st) {
    st = {
      sheet: new (doc.defaultView as Window & typeof globalThis).CSSStyleSheet(),
      modules: [],
    };
    states.set(doc, st);
  }
  const list = Array.isArray(modules) ? modules : [modules as StyleModule];
  if (mergeModuleOrder(st.modules, list)) {
    const rules = st.modules.map((m) => m.getRules()).join("\n");
    st.sheet.replaceSync(`@layer ${LAYER} {\n${rules}\n}`);
  }
  if (!doc.adoptedStyleSheets.includes(st.sheet))
    doc.adoptedStyleSheets = [st.sheet, ...doc.adoptedStyleSheets];
}

let installed = false;
export function installCodeMirrorStyles(): void {
  if (installed) return;
  installed = true;
  StyleModule.mount = adoptedMount as MountFn;
}

installCodeMirrorStyles();
