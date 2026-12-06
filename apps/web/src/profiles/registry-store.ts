// The profile registry in localStorage (`postapad:profiles`), written only inside the Web Lock `postapad:profiles` so two
// tabs creating a profile at the same moment cannot lose an entry. Unusable stored text is copied aside, never dropped.
import {
  PROFILES_CORRUPT_KEY,
  PROFILES_KEY,
  PROFILES_LOCK,
  parseRegistry,
  rediscoverProfiles,
  serializeRegistry,
  type ProfileRegistry,
} from "@postapad/core";
import { optionalGlobal } from "../optional-env";

function ls(): Storage | undefined {
  try {
    return optionalGlobal.localStorage;
  } catch {
    return undefined;
  }
}

export function readRegistryText(): string | null {
  try {
    return ls()?.getItem(PROFILES_KEY) ?? null;
  } catch {
    return null;
  }
}

export function readRegistry(): ProfileRegistry {
  return parseRegistry(readRegistryText()).registry;
}

const listeners = new Set<() => void>();
let watching = false;
const notify = (): void => listeners.forEach((fn) => fn());

/**
 * Calls `fn` whenever the profile list changes: a write in this tab, or another tab's write (the `storage` event).
 * Returns the unsubscribe function.
 */
export function subscribeRegistry(fn: () => void): () => void {
  if (!watching) {
    watching = true;
    try {
      optionalGlobal.addEventListener?.("storage", (e: Event) => {
        const key = (e as StorageEvent).key;
        if (key === null || key === PROFILES_KEY) notify();
      });
    } catch {
      /* no window */
    }
  }
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

function writeRegistry(r: ProfileRegistry): void {
  const store = ls();
  if (!store) return;
  const text = readRegistryText();
  if (text !== null && parseRegistry(text).corrupt) {
    try {
      if (store.getItem(PROFILES_CORRUPT_KEY) === null) store.setItem(PROFILES_CORRUPT_KEY, text);
    } catch {
      /* full */
    }
  }
  try {
    store.setItem(PROFILES_KEY, serializeRegistry(r));
    notify();
  } catch {
    /* keep the old registry */
  }
}

/** Runs `run` while holding the registry lock (no lock API = just runs it). */
export async function withRegistryLock<T>(run: () => T | Promise<T>): Promise<T> {
  const locks = optionalGlobal.navigator?.locks;
  if (!locks) return run();
  return locks.request(PROFILES_LOCK, run);
}

/** Read-modify-write under the registry lock. `fn` returns the new registry (the same object = no write). */
export async function updateRegistry(
  fn: (r: ProfileRegistry) => ProfileRegistry,
): Promise<ProfileRegistry> {
  return withRegistryLock(() => {
    const cur = readRegistry();
    const next = fn(cur);
    if (next !== cur) writeRegistry(next);
    return next;
  });
}

/**
 * A lost or reset registry must never hide data: re-adds every profile database that has no entry. Skipped where
 * `indexedDB.databases()` is missing. Never throws.
 */
export async function rediscoverProfileEntries(now = Date.now()): Promise<void> {
  try {
    if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") return;
    // The database list is read inside the registry lock, so a purge finishing in another tab cannot be undone by a
    // stale list (the purged id is also refused by the registry itself).
    await withRegistryLock(async () => {
      const dbs = await indexedDB.databases();
      const names = dbs.map((d) => d.name).filter((n): n is string => typeof n === "string");
      const cur = readRegistry();
      const next = rediscoverProfiles(cur, names, now);
      if (next !== cur) writeRegistry(next);
    });
  } catch {
    /* best effort */
  }
}
