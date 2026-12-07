import "./demo.css";
import { render } from "preact";
import { demoParams } from "./flags";

const HOME = "https://postapad.isaack.dev/";

// The demo's few words are kept here, not in the app's dictionaries: a demo-only string must not change the app.
const TEXT = {
  en: {
    label: "Demo",
    text: "Demo — nothing you type is kept.",
    get: "Get Postapad",
    back: "Back",
  },
  ko: {
    label: "데모",
    text: "데모입니다. 입력한 내용은 저장되지 않습니다.",
    get: "Postapad 받기",
    back: "뒤로",
  },
} as const;

function DemoBar() {
  const w = TEXT[demoParams().lang];
  return (
    <div class="demo-bar" role="region" aria-label={w.label}>
      <span class="demo-bar-text">
        {w.text} <a href={HOME}>{w.get}</a>
      </span>
      <button type="button" class="btn demo-bar-back" onClick={() => window.history.back()}>
        {w.back}
      </button>
    </div>
  );
}

/** The strip above the app when the demo is the whole page (not framed): what this is, and a way back. */
export function mountDemoBar(): void {
  const host = document.createElement("div");
  host.id = "demo-bar-host";
  document.body.prepend(host);
  document.body.classList.add("demo-top");
  render(<DemoBar />, host);
}
