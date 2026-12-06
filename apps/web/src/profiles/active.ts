// The profile of this page and every store name derived from it. Resolved once, synchronously, the first time a store
// name is needed (before any store reads a key); switching profiles reloads the page, so the answer never changes
// while a page lives. Modules ask `names()` here instead of spelling `postapad…` strings (a test enforces that).
import { DEFAULT_PROFILE_ID, profileStoreNames, type ProfileStoreNames } from "@postapad/core";
import { getPlatform } from "../platform";
import { readRegistryText } from "./registry-store";
import { resolveProfileId, type ProfileNotice } from "./resolve";

/** The tab's remembered profile (sessionStorage): survives a reload and a duplicated tab. */
export const SESSION_PROFILE_KEY = "postapad:profile";

let cached: { id: string; notice: ProfileNotice | null; names: ProfileStoreNames } | null = null;

function session(): Storage | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

function resolve(): NonNullable<typeof cached> {
  if (cached) return cached;
  let search = "";
  try {
    search = (globalThis as { location?: Location }).location?.search ?? "";
  } catch {
    /* no window */
  }
  const store = session();
  let remembered: string | null = null;
  try {
    remembered = store?.getItem(SESSION_PROFILE_KEY) ?? null;
  } catch {
    /* unavailable */
  }
  const r = resolveProfileId({
    search,
    session: remembered,
    registryText: readRegistryText(),
    desktop: getPlatform().desktop !== null,
  });
  if (!new URLSearchParams(search).has("view")) {
    try {
      store?.setItem(SESSION_PROFILE_KEY, r.id);
    } catch {
      /* unavailable */
    }
  }
  cached = { id: r.id, notice: r.notice, names: profileStoreNames(r.id) };
  return cached;
}

export const activeProfileId = (): string => resolve().id;
export const isDefaultProfile = (): boolean => resolve().id === DEFAULT_PROFILE_ID;
/** Why the requested profile was not opened (the shell tells the user), or null. */
export const activeProfileNotice = (): ProfileNotice | null => resolve().notice;
/** Every store name of the active profile. */
export const names = (): ProfileStoreNames => resolve().names;

/** Test hook: forget the resolved profile; `id` pins one. */
export function resetActiveProfileForTests(id?: string): void {
  cached = id === undefined ? null : { id, notice: null, names: profileStoreNames(id) };
}
