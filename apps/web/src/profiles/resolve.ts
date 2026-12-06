// Which profile a page belongs to. Pure and DOM-free: the caller hands in the address, the tab's remembered profile and
// the registry text. A profile is one vault; every store name comes from it (see `names()` in active.ts).
import {
  DEFAULT_PROFILE_ID,
  isPurging,
  normalizeProfileId,
  parseRegistry,
  purgedIds,
} from "@postapad/core";

export type ProfileNotice = "not-found" | "trashed";
export interface ResolvedProfile {
  id: string;
  /** Set when a requested profile could not be used and the default one opened instead. */
  notice: ProfileNotice | null;
}

export interface ResolveInput {
  /** `location.search` */
  search: string;
  /** The tab's remembered profile (sessionStorage), main windows only. */
  session: string | null;
  /** Raw registry text, or null. */
  registryText: string | null;
  /** The desktop app keeps one folder vault per window: profiles do not exist there, the default profile is always used. */
  desktop?: boolean;
}

/**
 * Main window: `?profile=` then the tab's remembered profile then the registry's `last`, else the default profile.
 * Note windows and the attachment viewer (`?view=`) only follow `?profile=` (no `?profile=` means the default profile).
 * An unknown or trashed requested profile falls back to the default profile with a notice.
 */
export function resolveProfileId(input: ResolveInput): ResolvedProfile {
  if (input.desktop) return { id: DEFAULT_PROFILE_ID, notice: null };
  const params = new URLSearchParams(input.search);
  const secondary = params.get("view") !== null;
  const asked = params.get("profile");
  const { registry } = parseRegistry(input.registryText);
  const candidate =
    asked !== null && asked !== ""
      ? asked
      : secondary
        ? DEFAULT_PROFILE_ID
        : (input.session ?? registry.last);
  const id = normalizeProfileId(candidate);
  if (id === null) return { id: DEFAULT_PROFILE_ID, notice: asked ? "not-found" : null };
  if (id === DEFAULT_PROFILE_ID) return { id, notice: null };
  // A deleted profile never comes back through an old address.
  if (purgedIds(registry).includes(id))
    return { id: DEFAULT_PROFILE_ID, notice: asked ? "not-found" : null };
  const entry = registry.profiles.find((p) => p.id === id);
  // A profile whose entry was lost can still be opened when the user asked for it by address (its data may exist).
  if (!entry) {
    return asked !== null && asked !== ""
      ? { id, notice: null }
      : { id: DEFAULT_PROFILE_ID, notice: null };
  }
  if (entry.trashedAt !== null || isPurging(entry))
    return { id: DEFAULT_PROFILE_ID, notice: "trashed" };
  return { id, notice: null };
}
