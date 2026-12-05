// Dev-only page for trying full WYSIWYG (served by `npm run dev` at /spikes/wysiwyg/; not part of the production
// build, which has index.html as its only entry). The real editor (CmEditor, the shared typing keys) runs in its
// full mode, with the prototype edit rules appended to its state. The panel below the editor shows the stored text
// with line endings made visible.
import "../../styles/tokens.css";
import "../../styles/ui.css";
import "../editor.css";
import { StateEffect } from "@codemirror/state";
import { CmEditor } from "../cm-editor";
import { createTypingKeyHandler } from "../typing-keys";
import { prototypeEditRules } from "./full-extension";
import { WYSIWYG_CORPUS } from "../full/corpus";

interface SpikeApi {
  get(): string;
  set(text: string): void;
  editor: CmEditor;
}
declare global {
  interface Window {
    __spike: SpikeApi;
  }
}

const host = document.getElementById("editor")!;
const out = document.getElementById("stored")!;
const pick = document.getElementById("case") as HTMLSelectElement;

const editor = new CmEditor(host, {
  label: "Note",
  placeholder: "",
  mode: "full",
  onKeyDown: createTypingKeyHandler({
    mac: () => /Mac/.test(navigator.platform),
    readOnly: () => false,
  }),
});

const show = () => {
  out.textContent = JSON.stringify(editor.getValue()).slice(1, -1).replace(/\\n/g, "\\n\n");
};

function set(text: string): void {
  editor.setValue(text); // fresh state (own line endings), then the prototype edit rules on top
  editor.view.dispatch({
    effects: StateEffect.appendConfig.of(prototypeEditRules(() => editor.isComposing())),
  });
  show();
}

for (const c of WYSIWYG_CORPUS) {
  const o = document.createElement("option");
  o.value = c.name;
  o.textContent = `${c.area}: ${c.name}`;
  pick.appendChild(o);
}
pick.addEventListener("change", () => {
  const c = WYSIWYG_CORPUS.find((x) => x.name === pick.value);
  if (c) set(c.text);
});

editor.onChange(show);
set(WYSIWYG_CORPUS.find((c) => c.name === "mixed-note")?.text ?? "");
window.__spike = { get: () => editor.getValue(), set, editor };
