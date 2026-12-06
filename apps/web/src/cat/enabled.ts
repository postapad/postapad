// On/off switch and size of the cat: the `cat`, `catSize`, `catArt` and `catCoat` fields of the settings store (export/import carry them).
import { useEffect, useState } from "preact/hooks";
import type { CatArt, CatCoat, CatSize } from "@postapad/core";
import { getSettings, setSettings, subscribeSettings } from "../settings/store";

export const isCatEnabled = (): boolean => getSettings().cat;

export function setCatEnabled(on: boolean): void {
  setSettings({ cat: on });
}

export const CAT_PX: Record<CatSize, number> = { small: 48, medium: 80, large: 120 };

function useSetting<T>(read: () => T): T {
  const [v, setV] = useState(read);
  useEffect(() => {
    const fn = () => setV(read());
    const off = subscribeSettings(fn);
    fn();
    return off;
  }, []);
  return v;
}

export const useCatEnabled = (): boolean => useSetting(isCatEnabled);
export const useCatSize = (): CatSize => useSetting(() => getSettings().catSize);
export const useCatArt = (): CatArt => useSetting(() => getSettings().catArt);
export const useCatCoat = (): CatCoat => useSetting(() => getSettings().catCoat);
