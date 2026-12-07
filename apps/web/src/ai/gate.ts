// The AI gate (AI stays invisible until configured): AI surfaces exist only while AI is on and a provider is usable here. `whenAiAvailable`
// registers commands when the gate opens and unregisters them when it closes; nothing is registered while closed.
import { useEffect, useState } from "preact/hooks";
import { isAiAvailable, type AiSettings } from "@postapad/core";
import { getPlatform } from "../platform";
import { getSettings, subscribeSettings } from "../settings/store";
import { isAgyEnabled, subscribeAgyEnabled } from "./agy-state";

/** Where the gate reads its state from (settings + platform in the app, a fake in tests). */
export interface GateSource {
  isAvailable(): boolean;
  /** Calls `fn` after any change that may affect the gate; returns the unsubscribe. */
  subscribe(fn: () => void): () => void;
}

export const settingsGateSource: GateSource = {
  isAvailable: () => {
    const platform = getPlatform();
    // A desktop shell below API 6 has no AI bridge: the gate stays closed whatever the settings say.
    if (platform.desktop && !platform.desktop.ai) return false;
    return isAiAvailable(getSettings().ai, platform.kind, isAgyEnabled());
  },
  subscribe: (fn) => {
    const offSettings = subscribeSettings(() => fn());
    const offAgy = subscribeAgyEnabled(fn);
    return () => {
      offSettings();
      offAgy();
    };
  },
};

export const aiSettings = (): AiSettings => getSettings().ai;

export const isAiAvailableNow = (source: GateSource = settingsGateSource): boolean =>
  source.isAvailable();

/** What a registration returns: one unregister function, several, or nothing. */
export type Unregister = (() => void) | readonly (() => void)[] | undefined;

/**
 * Runs `register` while the gate is open and the returned unregister(s) when it closes. Settings changes that leave
 * the gate open do not re-register. Returns a dispose function (unregisters and stops listening).
 */
export function whenAiAvailable(
  register: () => Unregister,
  source: GateSource = settingsGateSource,
): () => void {
  let undo: (() => void)[] | null = null;
  const sync = (): void => {
    const open = source.isAvailable();
    if (open && undo === null) {
      const r = register();
      undo = typeof r === "function" ? [r] : r ? [...r] : [];
    } else if (!open && undo !== null) {
      const fns = undo;
      undo = null;
      for (const fn of fns) fn();
    }
  };
  const off = source.subscribe(sync);
  sync();
  return () => {
    off();
    if (undo !== null) {
      const fns = undo;
      undo = null;
      for (const fn of fns) fn();
    }
  };
}

/** True while the gate is open; re-renders on change. */
export function useAiAvailable(source: GateSource = settingsGateSource): boolean {
  const [open, setOpen] = useState(() => source.isAvailable());
  useEffect(() => {
    const fn = (): void => setOpen(source.isAvailable());
    const off = source.subscribe(fn);
    fn(); // a change between first render and subscription
    return off;
  }, [source]);
  return open;
}
