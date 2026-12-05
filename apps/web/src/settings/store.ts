// Reactive settings store over the single `postapad:settings` localStorage key.
// Writes are merge-safe (unknown keys kept). Unparseable stored text is backed up, never deleted.
import { optionalGlobal } from "../optional-env";
import {
  DEFAULT_SETTINGS,
  SETTINGS_CORRUPT_KEY,
  SETTINGS_KEY,
  mergeRaw,
  normalizeSettings,
  parseRaw,
  type Settings,
} from "@postapad/core";

type Listener = (s: Settings) => void;

const listeners = new Set<Listener>();
let current: Settings = DEFAULT_SETTINGS;
let loaded = false;

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function backupCorrupt(ls: Storage, text: string): void {
  try {
    if (ls.getItem(SETTINGS_CORRUPT_KEY) === null) ls.setItem(SETTINGS_CORRUPT_KEY, text);
  } catch {
    /* storage full or unavailable */
  }
}

/** Re-read storage. A corrupt value is backed up but left in place until the next write. */
function read(): Settings {
  const ls = storage();
  let text: string | null = null;
  try {
    text = ls?.getItem(SETTINGS_KEY) ?? null;
  } catch {
    /* unavailable */
  }
  const { raw, corrupt } = parseRaw(text);
  if (corrupt && ls && text !== null) backupCorrupt(ls, text);
  return normalizeSettings(raw);
}

function publish(next: Settings): void {
  const changed = (Object.keys(next) as (keyof Settings)[]).some((k) => next[k] !== current[k]);
  current = next;
  if (changed) listeners.forEach((fn) => fn(current));
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  current = read();
  try {
    optionalGlobal.addEventListener?.("storage", (e: Event) => {
      const key = (e as StorageEvent).key;
      if (key === null || key === SETTINGS_KEY) publish(read());
    });
  } catch {
    /* no window */
  }
}

export function getSettings(): Settings {
  ensureLoaded();
  return current;
}

/** Fresh read from storage (also refreshes the cached value). */
export function readSettings(): Settings {
  ensureLoaded();
  publish(read());
  return current;
}

export function subscribeSettings(fn: Listener): () => void {
  ensureLoaded();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Merge a patch into the stored object (unknown keys kept; null deletes a key). Memory-only if storage throws. */
export function setSettings(patch: Partial<Record<string, unknown>>): Settings {
  ensureLoaded();
  const ls = storage();
  let text: string | null = null;
  try {
    text = ls?.getItem(SETTINGS_KEY) ?? null;
  } catch {
    /* unavailable */
  }
  const { raw, corrupt } = parseRaw(text);
  if (corrupt && ls && text !== null) backupCorrupt(ls, text);
  const merged = mergeRaw(raw, patch);
  try {
    ls?.setItem(SETTINGS_KEY, JSON.stringify(merged));
  } catch {
    /* keep the change in memory only */
  }
  publish(normalizeSettings(merged));
  return current;
}

/** Test hook: forget cached state so the next access re-reads storage. */
export function resetSettingsStoreForTests(): void {
  loaded = false;
  current = DEFAULT_SETTINGS;
  listeners.clear();
}
