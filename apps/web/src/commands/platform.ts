// Platform detection for shortcut display and matching.
import { useEffect, useState } from "preact/hooks";
import { subscribeRegistry, registryRevision } from "./registry";
import { subscribeSettings } from "../settings";
import { subscribeLang } from "../i18n";
import { getPlatform } from "../platform";

export function isMac(): boolean {
  const nav = globalThis.navigator as
    (Navigator & { userAgentData?: { platform?: string } }) | undefined;
  if (!nav) return false;
  // `navigator.platform` is deprecated but the only source on engines without userAgentData.
  // eslint-disable-next-line @typescript-eslint/no-deprecated
  const platform = nav.userAgentData?.platform || nav.platform || "";
  return /Mac|iPhone|iPad|iPod/i.test(platform);
}

/**
 * Firefox (Gecko), where some Ctrl+Shift chords stay with the browser (Ctrl+Shift+K opens the web console). Read
 * from the user agent: the question is which browser handles the keys, not what device this is.
 */
export function isFirefox(): boolean {
  const nav = globalThis.navigator as Navigator | undefined; // none in Node (unit tests)
  return nav !== undefined && /\bFirefox\//.test(nav.userAgent);
}

/**
 * An installed app window (installed PWA or the desktop app) rather than a browser tab. Only there does the
 * browser leave Ctrl/Cmd+N (new window) to the page, so a shortcut on it is offered only here.
 */
export function isAppWindow(): boolean {
  if (getPlatform().kind === "desktop") return true; // the desktop app has no browser chrome that keeps Ctrl+N
  const mm = globalThis.matchMedia;
  if (typeof mm !== "function") return false;
  return ["standalone", "window-controls-overlay"].some(
    (mode) => mm(`(display-mode: ${mode})`).matches,
  );
}

/** Re-render when commands, settings or the UI language change. */
export function useCommandState(): number {
  const [, setN] = useState(0);
  useEffect(() => {
    const bump = () => setN((n) => n + 1);
    const offs = [subscribeRegistry(bump), subscribeSettings(bump), subscribeLang(bump)];
    bump(); // catch a change (e.g. the language chunk arriving) between first render and subscription
    return () => offs.forEach((off) => off());
  }, []);
  return registryRevision();
}
