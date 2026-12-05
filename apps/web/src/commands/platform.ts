// Platform detection for shortcut display and matching.
import { useEffect, useState } from "preact/hooks";
import { subscribeRegistry, registryRevision } from "./registry";
import { subscribeSettings } from "../settings";
import { subscribeLang } from "../i18n";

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
 * An installed app window rather than a browser tab. Only there does the browser leave Ctrl/Cmd+N (new window) to
 * the page, so a shortcut on it is offered only here.
 */
export function isAppWindow(): boolean {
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
