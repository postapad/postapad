// The profile registry: which profiles exist on this device. One JSON text (the app stores it under `postapad:profiles`;
// a desktop shell can keep the same text in a file). Parsing never throws, always yields a "default" entry, and keeps
// unknown fields (never delete user data). Pure and DOM-free.

import { ACCENT_IDS, type AccentId } from "../settings/schema";
import { DEFAULT_PROFILE_ID, normalizeProfileId } from "./ids";
import { PROFILE_DB_PATTERN } from "./names";

export const PROFILES_KEY = "postapad:profiles";
/** Text that could not be parsed is copied here, never deleted. */
export const PROFILES_CORRUPT_KEY = "postapad:profiles:corrupt";
/** Web Lock held while a registry read-modify-write runs. */
export const PROFILES_LOCK = "postapad:profiles";
export const PROFILE_NAME_MAX = 40;

/** Where the registry text lives; the web uses localStorage, the desktop shell a file. */
export interface ProfileRegistryStore {
  read(): string | null;
  write(text: string): void;
}

export interface ProfileEntry {
  id: string;
  /** null = the localized default name (only meaningful for the default profile). */
  name: string | null;
  color: AccentId;
  createdAt: number;
  trashedAt: number | null;
  /** Unknown fields of a newer app are kept as they are. */
  [extra: string]: unknown;
}

export interface ProfileRegistry {
  v: 1;
  /** Profile a fresh tab opens. */
  last: string;
  profiles: ProfileEntry[];
  [extra: string]: unknown;
}

export interface ParsedRegistry {
  registry: ProfileRegistry;
  /** True when text existed but was unusable: copy it to PROFILES_CORRUPT_KEY before writing. */
  corrupt: boolean;
}

export function defaultEntry(): ProfileEntry {
  return { id: DEFAULT_PROFILE_ID, name: null, color: "blue", createdAt: 0, trashedAt: null };
}

export function emptyRegistry(): ProfileRegistry {
  return { v: 1, last: DEFAULT_PROFILE_ID, profiles: [defaultEntry()] };
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

function parseEntry(v: unknown): ProfileEntry | null {
  if (!isObj(v)) return null;
  const id = normalizeProfileId(v.id);
  if (id === null) return null;
  const isDefault = id === DEFAULT_PROFILE_ID;
  const name =
    typeof v.name === "string" && validateProfileName(v.name) === null
      ? v.name.trim()
      : isDefault
        ? null
        : "Profile";
  return {
    ...v,
    id,
    name,
    color: (ACCENT_IDS as readonly unknown[]).includes(v.color) ? (v.color as AccentId) : "blue",
    createdAt: typeof v.createdAt === "number" && Number.isFinite(v.createdAt) ? v.createdAt : 0,
    // The default profile can never be trashed.
    trashedAt:
      !isDefault && typeof v.trashedAt === "number" && Number.isFinite(v.trashedAt)
        ? v.trashedAt
        : null,
  };
}

export function parseRegistry(text: string | null | undefined): ParsedRegistry {
  if (text === null || text === undefined || text === "")
    return { registry: emptyRegistry(), corrupt: false };
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { registry: emptyRegistry(), corrupt: true };
  }
  if (!isObj(v) || !Array.isArray(v.profiles)) return { registry: emptyRegistry(), corrupt: true };
  const seen = new Set<string>();
  const profiles: ProfileEntry[] = [];
  for (const x of v.profiles as unknown[]) {
    const e = parseEntry(x);
    if (e === null || seen.has(e.id)) continue;
    seen.add(e.id);
    profiles.push(e);
  }
  if (!seen.has(DEFAULT_PROFILE_ID)) profiles.unshift(defaultEntry());
  const last = normalizeProfileId(v.last);
  const lastOk = last !== null && profiles.some((p) => p.id === last && p.trashedAt === null);
  return {
    registry: { ...v, v: 1, last: lastOk ? last : DEFAULT_PROFILE_ID, profiles },
    corrupt: false,
  };
}

export const serializeRegistry = (r: ProfileRegistry): string => JSON.stringify(r);

/** Comparison key for "same name": NFC, case folded, trimmed. */
export const profileNameKey = (name: string): string =>
  name.normalize("NFC").trim().toLowerCase().toUpperCase();

/** null = valid. Otherwise a reason code the UI maps to a message. */
export function validateProfileName(name: string): "empty" | "too-long" | "control" | null {
  const n = name.normalize("NFC").trim();
  if (n === "") return "empty";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f]/.test(n)) return "control";
  if (Array.from(n).length > PROFILE_NAME_MAX) return "too-long";
  return null;
}

/** Checks a new or renamed name against the non-trashed profiles (the profile being renamed is skipped). */
export function checkProfileName(
  r: ProfileRegistry,
  name: string,
  selfId?: string,
): "empty" | "too-long" | "control" | "taken" | null {
  const bad = validateProfileName(name);
  if (bad !== null) return bad;
  const key = profileNameKey(name);
  for (const p of r.profiles) {
    if (p.id === selfId || p.trashedAt !== null || p.name === null) continue;
    if (profileNameKey(p.name) === key) return "taken";
  }
  return null;
}

export const activeProfiles = (r: ProfileRegistry): ProfileEntry[] =>
  r.profiles.filter((p) => p.trashedAt === null);

export function findProfile(r: ProfileRegistry, id: string): ProfileEntry | undefined {
  return r.profiles.find((p) => p.id === id);
}

function mapEntry(
  r: ProfileRegistry,
  id: string,
  fn: (p: ProfileEntry) => ProfileEntry,
): ProfileRegistry {
  return { ...r, profiles: r.profiles.map((p) => (p.id === id ? fn(p) : p)) };
}

export function addProfile(
  r: ProfileRegistry,
  id: string,
  name: string,
  color: AccentId,
  now: number,
): ProfileRegistry {
  const pid = normalizeProfileId(id);
  if (pid === null || pid === DEFAULT_PROFILE_ID || r.profiles.some((p) => p.id === pid))
    throw new Error("Invalid profile id");
  const err = checkProfileName(r, name);
  if (err !== null) throw new Error(`Invalid profile name: ${err}`);
  return {
    ...r,
    profiles: [
      ...r.profiles,
      { id: pid, name: name.normalize("NFC").trim(), color, createdAt: now, trashedAt: null },
    ],
  };
}

export function renameProfile(
  r: ProfileRegistry,
  id: string,
  name: string,
  color?: AccentId,
): ProfileRegistry {
  const err = checkProfileName(r, name, id);
  if (err !== null) throw new Error(`Invalid profile name: ${err}`);
  return mapEntry(r, id, (p) => ({
    ...p,
    name: name.normalize("NFC").trim(),
    color: color ?? p.color,
  }));
}

/** Why a profile cannot be trashed now, or null. `heldElsewhere` = its vault lock is held by another window. */
export function trashBlocker(
  r: ProfileRegistry,
  id: string,
  activeId: string,
  heldElsewhere: boolean,
): "default" | "active" | "locked" | "missing" | null {
  if (id === DEFAULT_PROFILE_ID) return "default";
  if (!findProfile(r, id)) return "missing";
  if (id === activeId) return "active";
  return heldElsewhere ? "locked" : null;
}

export function trashProfile(r: ProfileRegistry, id: string, now: number): ProfileRegistry {
  if (id === DEFAULT_PROFILE_ID) throw new Error("The default profile cannot be trashed");
  const out = mapEntry(r, id, (p) => ({ ...p, trashedAt: now }));
  return out.last === id ? { ...out, last: DEFAULT_PROFILE_ID } : out;
}

/** Restoring fails when the name now clashes with a non-trashed profile. */
export function restoreProfile(r: ProfileRegistry, id: string): ProfileRegistry {
  const p = findProfile(r, id);
  if (p && isPurging(p)) throw new Error("The profile is being deleted");
  if (p?.name != null) {
    const err = checkProfileName(r, p.name, id);
    if (err !== null) throw new Error(`Invalid profile name: ${err}`);
  }
  return mapEntry(r, id, (e) => ({ ...e, trashedAt: null }));
}

export function setLastProfile(r: ProfileRegistry, id: string): ProfileRegistry {
  const p = findProfile(r, id);
  return p?.trashedAt === null ? { ...r, last: id } : r;
}

/**
 * Re-adds profiles whose database exists but whose entry is missing (a lost or reset registry must never hide data).
 * `dbNames` = names from `indexedDB.databases()`. Returns the same object when nothing was added.
 */
export function rediscoverProfiles(
  r: ProfileRegistry,
  dbNames: readonly string[],
  now: number,
): ProfileRegistry {
  const known = new Set([...r.profiles.map((p) => p.id), ...purgedIds(r)]);
  const names = new Set(r.profiles.map((p) => p.name));
  const added: ProfileEntry[] = [];
  let n = 0;
  for (const db of dbNames) {
    const id = PROFILE_DB_PATTERN.exec(db)?.[1];
    if (id === undefined || known.has(id)) continue;
    known.add(id);
    let name: string;
    do name = `Recovered profile ${++n}`;
    while (names.has(name));
    names.add(name);
    added.push({ id, name, color: "gray", createdAt: now, trashedAt: null });
  }
  return added.length === 0 ? r : { ...r, profiles: [...r.profiles, ...added] };
}

/** Most purged ids the registry remembers (a stale address of a deleted profile must not bring it back). */
export const PURGED_MAX = 500;

/** Ids of profiles that were deleted for good (rediscovery and address lookup refuse them). */
export function purgedIds(r: ProfileRegistry): string[] {
  const v = r.purged;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** A permanent delete started for this entry: it can neither be restored nor opened until it finishes. */
export const isPurging = (p: ProfileEntry): boolean => p.purging === true;

/**
 * Marks a trashed profile as being deleted (the first step of a permanent delete, written under the registry lock).
 * Throws when the profile is the default one, unknown, or not in the trash.
 */
export function beginPurge(r: ProfileRegistry, id: string): ProfileRegistry {
  if (id === DEFAULT_PROFILE_ID) throw new Error("The default profile cannot be removed");
  const p = findProfile(r, id);
  if (p?.trashedAt == null) throw new Error("Only a trashed profile can be removed");
  return isPurging(p) ? r : mapEntry(r, id, (e) => ({ ...e, purging: true }));
}

/** Clears the deleting mark (nothing was deleted yet). */
export function cancelPurge(r: ProfileRegistry, id: string): ProfileRegistry {
  const p = findProfile(r, id);
  if (p === undefined || !isPurging(p)) return r;
  return mapEntry(r, id, (e) => {
    const rest = { ...e };
    delete rest.purging;
    return rest;
  });
}

/** Drops a trashed profile's entry (the last step of a permanent delete) and remembers the id as purged. */
export function removeProfile(r: ProfileRegistry, id: string): ProfileRegistry {
  if (id === DEFAULT_PROFILE_ID) throw new Error("The default profile cannot be removed");
  const p = findProfile(r, id);
  if (!p) return r;
  if (p.trashedAt === null) throw new Error("Only a trashed profile can be removed");
  return {
    ...r,
    last: r.last === id ? DEFAULT_PROFILE_ID : r.last,
    purged: [...purgedIds(r).filter((x) => x !== id), id].slice(-PURGED_MAX),
    profiles: r.profiles.filter((e) => e.id !== id),
  };
}
