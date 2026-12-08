// Permanent delete of a profile (explicit, only from the profile trash). Order is fixed so a crash half-way leaves an
// entry marked "purging" that a second run finishes: mark (under the registry lock; Restore and open refuse it), then
// database and attachment files, then every localStorage key of the profile, and the registry entry last. Never
// touches the default profile or the active one.
import {
  DEFAULT_PROFILE_ID,
  beginPurge,
  cancelPurge,
  findProfile,
  isPurging,
  normalizeProfileId,
  profileStoreNames,
  removeProfile,
} from "@postapad/core";
import { optionalGlobal } from "../optional-env";
import { deleteGitSecrets } from "../git/secret-store";
import { deleteChatsDb } from "../ai/chat/db";
import { deleteDreamDb } from "../ai/dream/store";
import { DestroyBlockedError, IdbBackend } from "../storage/idb-backend";
import { activeProfileId } from "./active";
import { readRegistry, updateRegistry } from "./registry-store";

/**
 * done: deleted. refused: not a trashed, inactive, non-default profile. locked: another window uses it (nothing
 * changed). waiting: other windows still hold the database; the delete is queued and finishes when they close (the
 * profile stays marked, run it again to finish the rest). failed: stopped half-way (the mark stays; run it again).
 */
export type PurgeResult = "done" | "refused" | "locked" | "waiting" | "failed";

export interface PurgeOptions {
  /** Called when the database is held open by another window and the delete has to wait. */
  onWaiting?: () => void;
  /** How long to wait for those windows (ms). Default 15000. */
  blockedTimeoutMs?: number;
}

/**
 * True when some window holds or waits for any Web Lock of profile `id` (vault lock, note-window locks, ...). Only for
 * a non-default profile: the default profile's lock names share their prefix with device-wide ones.
 */
export async function profileInUse(id: string): Promise<boolean> {
  const locks = optionalGlobal.navigator?.locks;
  if (!locks?.query) return false;
  const prefix = profileStoreNames(id).lsPrefix;
  const state = await locks.query();
  return [...(state.held ?? []), ...(state.pending ?? [])].some(
    (l) => l.name?.startsWith(prefix) === true,
  );
}

export async function purgeProfile(rawId: string, opts: PurgeOptions = {}): Promise<PurgeResult> {
  const id = normalizeProfileId(rawId);
  if (id === null || id === DEFAULT_PROFILE_ID || id === activeProfileId()) return "refused";
  try {
    // Mark first, inside the registry lock, so a Restore from another tab can no longer win.
    const st = { marked: false, fresh: false };
    await updateRegistry((r) => {
      const e = findProfile(r, id);
      if (e?.trashedAt == null) return r;
      st.marked = true;
      st.fresh = !isPurging(e);
      return beginPurge(r, id);
    });
    if (!st.marked) return "refused";
    if (await profileInUse(id)) {
      // A first attempt deleted nothing: back to a plain trashed profile. An earlier attempt may have, so keep the mark.
      if (st.fresh) await updateRegistry((r) => cancelPurge(r, id));
      return "locked";
    }
    const n = profileStoreNames(id);
    try {
      await IdbBackend.destroy(n.db, {
        onBlocked: opts.onWaiting,
        blockedTimeoutMs: opts.blockedTimeoutMs ?? 15000,
      });
    } catch (err) {
      if (err instanceof DestroyBlockedError) return "waiting";
      throw err;
    }
    // The git token store goes too; not awaited, a blocked delete finishes when its last connection closes.
    void deleteGitSecrets(n.gitSecretsDb);
    // The profile's AI chats (device-only data) go with it: this is the explicit delete. Not awaited either.
    void deleteChatsDb(n.aiChatsDb);
    void deleteDreamDb(n.aiDreamDb);
    // Installed plugins (code, grants, data) belong to the profile too.
    void deleteDreamDb(n.pluginsDb);
    const ls = optionalGlobal.localStorage;
    if (!ls) throw new Error("No local storage");
    const keys: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const k = ls.key(i);
      if (k?.startsWith(n.lsPrefix) === true) keys.push(k);
    }
    keys.forEach((k) => ls.removeItem(k));
    await updateRegistry((r) => removeProfile(r, id));
    return "done";
  } catch (err) {
    console.warn("could not delete the profile", err);
    return "failed";
  }
}

/** True when the entry of `id` is marked as being deleted. */
export const isBeingPurged = (id: string): boolean => {
  const e = findProfile(readRegistry(), id);
  return e !== undefined && isPurging(e);
};
