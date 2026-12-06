// The Profile menu: switch between profiles and create one. A profile is a separate vault on this device (its notes
// never show up in another profile). Switching reloads the page into the chosen profile after everything is saved.
import {
  DEFAULT_PROFILE_ID,
  activeProfiles,
  addProfile,
  checkProfileName,
  setLastProfile,
  ulid,
} from "@postapad/core";
import type { ProfileEntry } from "@postapad/core";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { t } from "../i18n";
import { showToast } from "../shell/toast";
import { flushAll } from "../update/check";
import { SESSION_PROFILE_KEY, activeProfileId, activeProfileNotice } from "./active";
import { readRegistry, updateRegistry } from "./registry-store";

export const PROFILE_MENU = "profile";
export const PROFILE_NEW = "profile.new";
const switchId = (id: string): string => `profile.switch.${id}`;

export const profileLabel = (p: ProfileEntry): string => p.name ?? t("profile.default", "Default");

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

const nameError = (code: string): string =>
  code === "taken"
    ? t("profile.err.taken", "A profile with this name already exists.")
    : code === "too-long"
      ? t("profile.err.long", "The name is too long (40 characters at most).")
      : t("profile.err.empty", "Enter a name for the profile.");

async function createProfile(): Promise<void> {
  const name = window.prompt(t("profile.new.prompt", "Name of the new profile"), "");
  if (name === null) return;
  const err = checkProfileName(readRegistry(), name);
  if (err !== null) {
    showToast(nameError(err));
    return;
  }
  const id = ulid();
  try {
    await updateRegistry((r) => addProfile(r, id, name, "blue", Date.now()));
  } catch {
    showToast(nameError("taken")); // another tab took the name a moment ago
    return;
  }
  await switchProfile(id);
}

export function registerProfileCommands(): void {
  registerMenu({
    id: PROFILE_MENU,
    title: () => {
      const cur = readRegistry().profiles.find((p) => p.id === activeProfileId());
      return `${t("menu.profile", "Profile")}: ${cur ? profileLabel(cur) : t("profile.default", "Default")}`;
    },
    order: 5,
  });
  const entries = activeProfiles(readRegistry());
  for (const p of entries) {
    registerCommand({
      id: switchId(p.id),
      title: () => t("profile.switchTo", "Switch to {name}", { name: profileLabel(p) }),
      checked: () => p.id === activeProfileId(),
      run: () => switchProfile(p.id),
    });
  }
  registerCommand({
    id: PROFILE_NEW,
    title: () => t("profile.new", "New profile…"),
    run: createProfile,
  });
  registerMenuItems(PROFILE_MENU, [...entries.map((p) => switchId(p.id)), "-", PROFILE_NEW]);
  const notice = activeProfileNotice();
  if (notice !== null) {
    showToast(
      notice === "trashed"
        ? t("profile.trashed", "That profile is in the trash. Opened the default profile.")
        : t("profile.notFound", "Profile not found. Opened the default profile."),
    );
  }
}
