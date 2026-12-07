// A reload started from Settings brings Settings back: the dialog opens again and scrolls to the part that asked for
// the reload. Kept for one page load in this tab only (session storage).
import { names } from "../profiles/active";

const KEY = names().reopenSettings;

/** Remember to reopen Settings at the element with this test id after the next load. */
export function markReopenSettings(target: string): void {
  try {
    sessionStorage.setItem(KEY, target);
  } catch {
    // no session storage: Settings simply stays closed
  }
}

/** The element to scroll to when Settings should reopen now, or null. Read once. */
export function takeReopenSettings(): string | null {
  try {
    const v = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return v !== null && /^[\w-]+$/.test(v) ? v : null;
  } catch {
    return null;
  }
}
