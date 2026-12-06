// Profile commands: the chip menu (Mod+Alt+P), switching, creating and managing profiles. A profile is a separate vault
// on this device (its notes never show up in another profile). Switching reloads the page into the chosen profile after
// everything is saved.
import {
  DEFAULT_PROFILE_ID,
  activeProfiles,
  addProfile,
  profileStoreNames,
  setLastProfile,
  splitSettings,
  ulid,
} from "@postapad/core";
import type { AccentId } from "@postapad/core";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { t } from "../i18n";
import { optionalGlobal } from "../optional-env";
import { getSettings } from "../settings";
import { showToast } from "../shell/toast";
import { flushAll } from "../update/check";
import { SESSION_PROFILE_KEY, activeProfileId, activeProfileNotice } from "./active";
import { readRegistry, subscribeRegistry, updateRegistry } from "./registry-store";
import { requestOpenMenu, setManageOpen } from "./ui";
import { profileLabel } from "./view";

export const PROFILE_CHIP = "profile.chip";
export const PROFILE_NEW = "profile.new";
export const PROFILE_MANAGE = "profile.manage";
/** Opens the profile menu in the app bar. Matched by key position, so a Korean layout works too. */
export const PROFILE_SHORTCUT = "Mod+Alt+P";
export const switchId = (id: string): string => `profile.switch.${id}`;

/** Opens the page in profile `id` after saving; the registry remembers it for fresh tabs. */
export async function switchProfile(id: string): Promise<void> {
  if (id === activeProfileId()) return;
  await flushAll();
  await updateRegistry((r) => setLastProfile(r, id));
  try {
    sessionStorage.setItem(SESSION_PROFILE_KEY, id);
  } catch {
    /* the address below carries the profile anyway */
  }
  const u = new URL(location.href);
  u.search = "";
  u.hash = "";
  if (id !== DEFAULT_PROFILE_ID) u.searchParams.set("profile", id);
  location.assign(u.toString());
}

export interface NewProfile {
  name: string;
  color: AccentId;
  /** Start with this profile's notes naming, order, labels and revision settings. */
  copySettings: boolean;
}

/** Adds a profile entry (the database is created the first time it is opened). Throws when the name is not valid. */
export async function createProfile(p: NewProfile): Promise<string> {
  const id = ulid();
  await updateRegistry((r) => addProfile(r, id, p.name, p.color, Date.now()));
  if (p.copySettings) {
    try {
      const own = splitSettings({ ...getSettings() }).profile;
      optionalGlobal.localStorage?.setItem(profileStoreNames(id).settings, JSON.stringify(own));
    } catch {
      /* the new profile starts with defaults */
    }
  }
  return id;
}

/** Opens a profile in a new window (call synchronously from a click so the popup is allowed). */
export function openProfileInNewWindow(id: string): void {
  const u = new URL(location.href);
  u.search = "";
  u.hash = "";
  if (id !== DEFAULT_PROFILE_ID) u.searchParams.set("profile", id);
  window.open(u.toString(), "_blank");
}

let unregister: (() => void)[] = [];

function registerSwitchCommands(): void {
  unregister.forEach((fn) => fn());
  unregister = activeProfiles(readRegistry()).map((p) =>
    registerCommand({
      id: switchId(p.id),
      title: () => t("profile.switchTo", "Switch to {name}", { name: profileLabel(p) }),
      checked: () => p.id === activeProfileId(),
      run: () => switchProfile(p.id),
    }),
  );
}

export function registerProfileCommands(): void {
  registerCommand({
    id: PROFILE_CHIP,
    title: () => t("profile.menu", "Profile menu"),
    shortcut: PROFILE_SHORTCUT,
    run: requestOpenMenu,
  });
  registerCommand({
    id: PROFILE_NEW,
    title: () => t("profile.new", "New profile…"),
    run: () => setManageOpen(true),
  });
  registerCommand({
    id: PROFILE_MANAGE,
    title: () => t("profile.manage", "Manage profiles…"),
    run: () => setManageOpen(true),
  });
  registerMenuItems("file", ["-", PROFILE_NEW, PROFILE_MANAGE]);
  // The per-profile "Switch to" commands (command palette) follow the list, also when another tab changes it.
  registerSwitchCommands();
  subscribeRegistry(registerSwitchCommands);
  const notice = activeProfileNotice();
  if (notice !== null) {
    showToast(
      notice === "trashed"
        ? t("profile.trashed", "That profile is in the trash. Opened the default profile.")
        : t("profile.notFound", "Profile not found. Opened the default profile."),
    );
  }
}
