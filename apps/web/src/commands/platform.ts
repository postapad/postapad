// Platform detection for shortcut display and matching.
import { useEffect, useState } from "preact/hooks";
import { subscribeRegistry, registryRevision } from "./registry";
import { subscribeSettings } from "../settings";
import { subscribeLang } from "../i18n";

export function isMac(): boolean {
  const nav = globalThis.navigator as
    (Navigator & { userAgentData?: { platform?: string } }) | undefined;
  if (!nav) return false;
  const platform = nav.userAgentData?.platform || nav.platform || "";
  return /Mac|iPhone|iPad|iPod/i.test(platform);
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
