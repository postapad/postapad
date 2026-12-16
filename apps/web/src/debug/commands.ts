// Help > "Debug log" (and Ctrl+Alt+Shift+L): opens the debug window. `window.open` runs inside the command, which the
// click, menu or key handler calls synchronously, so the browser does not take it for a pop-up.
import { MENU } from "../commands/builtin";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { t } from "../i18n";
import { showToast } from "../shell/toast";
import { log } from "./log";

export const DEBUG_WINDOW_NAME = "postapad-debug-log";

/** The debug window's address, relative to the app's base address. */
export function debugWindowUrl(base: string): string {
  const u = new URL(base);
  u.search = "";
  u.hash = "";
  u.searchParams.set("view", "debug");
  const profile = new URLSearchParams(location.search).get("profile");
  if (profile) u.searchParams.set("profile", profile);
  return u.toString();
}

export function openDebugWindow(): boolean {
  const w = window.open(
    debugWindowUrl(location.href),
    DEBUG_WINDOW_NAME,
    "popup=yes,width=1040,height=680",
  );
  log.info("window", "open debug window", { opened: w !== null });
  if (!w) {
    showToast(
      t("debug.blocked", "The browser blocked the debug window. Allow pop-ups for this site."),
    );
    return false;
  }
  w.focus();
  return true;
}

export function registerDebugLogCommands(): void {
  registerCommand({
    id: "help.debugLog",
    title: () => t("cmd.help.debugLog", "Debug log"),
    description: () =>
      t(
        "cmd.help.debugLog.hint",
        "Opens a window that lists what the app does, step by step. Nothing is sent anywhere.",
      ),
    shortcut: "Mod+Alt+Shift+L",
    capture: true,
    run: () => void openDebugWindow(),
  });
  registerMenuItems(MENU.help, ["help.debugLog"]);
}
