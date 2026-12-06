// What the UI shows of the profile list: names, the active entry, window titles, and a hook that follows the registry
// (also when another tab changes it).
import { DEFAULT_PROFILE_ID, activeProfiles, defaultEntry } from "@postapad/core";
import type { ProfileEntry, ProfileRegistry } from "@postapad/core";
import { useEffect, useState } from "preact/hooks";
import { t } from "../i18n";
import { activeProfileId } from "./active";
import { readRegistry, subscribeRegistry } from "./registry-store";

export const profileLabel = (p: ProfileEntry): string => p.name ?? t("profile.default", "Default");

export function currentProfile(r: ProfileRegistry = readRegistry()): ProfileEntry {
  const id = activeProfileId();
  return (
    r.profiles.find((p) => p.id === id) ?? {
      ...defaultEntry(),
      id,
      name: id === DEFAULT_PROFILE_ID ? null : "Profile",
    }
  );
}

/** The registry, kept current: re-renders when this tab or another tab changes the profile list. */
export function useRegistry(): ProfileRegistry {
  const [r, setR] = useState(readRegistry);
  useEffect(() => {
    const fn = () => setR(readRegistry());
    fn();
    return subscribeRegistry(fn);
  }, []);
  return r;
}

/**
 * `base` with the profile name appended once there is more than one profile (or this window is not in the default
 * profile), e.g. "Postapad — Work". Windows of a single-profile setup keep their plain title.
 */
export function windowTitle(base: string, r: ProfileRegistry = readRegistry()): string {
  const cur = currentProfile(r);
  if (activeProfiles(r).length < 2 && cur.id === DEFAULT_PROFILE_ID) return base;
  return `${base} — ${profileLabel(cur)}`;
}

/** Keeps the main window's title in step with the profile name. */
export function watchMainWindowTitle(): void {
  const apply = () => {
    document.title = windowTitle("Postapad");
  };
  apply();
  subscribeRegistry(apply);
}
