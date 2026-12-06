// Permanent delete of a profile (explicit, only from the profile trash). Order is fixed so a crash half-way leaves a
// trashed entry that a second run finishes: database and attachment files first, then every localStorage key of the
// profile, and the registry entry last. Never touches the default profile or the active one.
import {
  DEFAULT_PROFILE_ID,
  findProfile,
  normalizeProfileId,
  profileStoreNames,
  removeProfile,
} from "@postapad/core";
import { optionalGlobal } from "../optional-env";
import { IdbBackend } from "../storage/idb-backend";
import { activeProfileId } from "./active";
import { readRegistry, updateRegistry } from "./registry-store";

export type PurgeResult = "done" | "refused" | "locked" | "failed";

/** True when some window holds the vault lock of profile `id` (it is open for writing there). */
export async function profileInUse(id: string): Promise<boolean> {
  const locks = optionalGlobal.navigator?.locks;
  if (!locks?.query) return false;
  const state = await locks.query();
  const name = profileStoreNames(id).vaultLock;
  return (state.held ?? []).some((l) => l.name === name);
}

export async function purgeProfile(rawId: string): Promise<PurgeResult> {
  const id = normalizeProfileId(rawId);
  if (id === null || id === DEFAULT_PROFILE_ID || id === activeProfileId()) return "refused";
  const entry = findProfile(readRegistry(), id);
  if (!entry || entry.trashedAt === null) return "refused";
  try {
    if (await profileInUse(id)) return "locked";
    const n = profileStoreNames(id);
    await IdbBackend.destroy(n.db);
    const ls = optionalGlobal.localStorage;
    if (!ls) throw new Error("No local storage");
    const keys: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k !== null && k.startsWith(n.lsPrefix)) keys.push(k);
    }
    keys.forEach((k) => ls.removeItem(k));
    await updateRegistry((r) => removeProfile(r, id));
    return "done";
  } catch (err) {
    console.warn("could not delete the profile", err);
    return "failed";
  }
}
