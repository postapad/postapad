// Profile ids. A profile is one vault on this device. The built-in one is "default" and keeps every storage name the app
// used before profiles existed; any other profile is an upper-case ULID (never reused, never changes). Pure, DOM-free.

import { isUlid } from "../format/ulid";

export const DEFAULT_PROFILE_ID = "default";

/** True for "default" or a ULID. */
export function isProfileId(v: unknown): v is string {
  return v === DEFAULT_PROFILE_ID || isUlid(v);
}

/** Canonical form (ULIDs upper-case), or null when `v` is not a profile id. */
export function normalizeProfileId(v: unknown): string | null {
  if (v === DEFAULT_PROFILE_ID) return v;
  return isUlid(v) ? v.toUpperCase() : null;
}
