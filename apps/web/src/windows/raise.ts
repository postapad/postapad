// Bringing a window to the front. The desktop app asks its shell, which restores, shows and focuses the window above
// other apps' windows. A browser only lets a page focus a window from a user gesture (and not always then), so a
// message from another window can do nothing there: this is best effort and the page has no way to know it failed.
import { getPlatform } from "../platform";
import { onWindowsMessage } from "./channel";

/** Brings the window this page is in to the front. */
export function raiseThisWindow(): void {
  const desktop = getPlatform().desktop;
  if (desktop) {
    desktop.window.focus().catch(() => {
      window.focus();
    });
    return;
  }
  try {
    window.focus();
  } catch {
    // a browser that refuses: nothing more to do
  }
}

/** Secondary windows: bring this window to the front when the main window asks (gather windows). */
export function startRaiseListener(): () => void {
  return onWindowsMessage((m) => {
    if (m.type === "raise") raiseThisWindow();
  });
}
