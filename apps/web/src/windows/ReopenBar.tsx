// "Reopen N windows": after a restart, offers the note windows that were open last time. A button, because only a click
// lets the browser open windows. The windows come back at their last positions.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { reopenSavedWindows } from "./commands";
import {
  forgetWindow,
  reopenable,
  subscribeOpenWindows,
  windowRegistryReady,
  windowsAvailable,
} from "./registry";

export function ReopenBar() {
  useLang();
  const [ready, setReady] = useState(false);
  const [, bump] = useState(0);
  useEffect(() => {
    let live = true;
    void windowRegistryReady().then(() => live && setReady(true));
    const off = subscribeOpenWindows(() => bump((n) => n + 1));
    return () => {
      live = false;
      off();
    };
  }, []);
  if (!ready || !windowsAvailable()) return null;
  const list = reopenable();
  if (list.length === 0) return null;
  return (
    <div class="reopen-bar" role="status" data-testid="reopen-bar">
      <span>
        {t("window.reopen.text", "{n} note windows were open last time.", { n: list.length })}
      </span>
      <button
        type="button"
        class="btn btn--sm"
        data-testid="reopen-windows"
        onClick={() => {
          reopenSavedWindows();
          bump((n) => n + 1);
        }}
      >
        {t("window.reopen.button", "Reopen {n} windows", { n: list.length })}
      </button>
      <button
        type="button"
        class="btn btn--ghost btn--sm"
        data-testid="reopen-dismiss"
        onClick={() => {
          list.forEach((w) => forgetWindow(w.noteId));
          bump((n) => n + 1);
        }}
      >
        {t("window.reopen.dismiss", "Dismiss")}
      </button>
    </div>
  );
}
