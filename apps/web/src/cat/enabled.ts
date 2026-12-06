// On/off switch of the cat: the `cat` field of the settings store (so export/import carry it).
import { useEffect, useState } from "preact/hooks";
import { getSettings, setSettings, subscribeSettings } from "../settings/store";

export const isCatEnabled = (): boolean => getSettings().cat;

export function setCatEnabled(on: boolean): void {
  setSettings({ cat: on });
}

export function useCatEnabled(): boolean {
  const [on, setOn] = useState(isCatEnabled);
  useEffect(() => {
    const fn = () => setOn(isCatEnabled());
    const off = subscribeSettings(fn);
    fn();
    return off;
  }, []);
  return on;
}
