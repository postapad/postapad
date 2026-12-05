// Reactive settings store over the single `postapad:settings` localStorage key.
// Writes are merge-safe (unknown keys kept). Unparseable stored text is backed up, never deleted.
import {
  DEFAULT_SETTINGS,
  SETTINGS_CORRUPT_KEY,
  SETTINGS_KEY,
  mergeRaw,
  normalizeSettings,
  parseRaw,
  type RawSettings,
  type Settings,
} from "@postapad/core";

type Listener = (s: Settings) => void;

const listeners = new Set<Listener>();
let current: Settings = DEFAULT_SETTINGS;
/** The stored object as read (unknown keys and values included). */
let currentRaw: RawSettings = {};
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
function read(): { settings: Settings; raw: RawSettings } {
  const ls = storage();
  let text: string | null = null;
  try {
    text = ls?.getItem(SETTINGS_KEY) ?? null;
  } catch {
    /* unavailable */
  }
  const { raw, corrupt } = parseRaw(text);
  if (corrupt && ls && text !== null) backupCorrupt(ls, text);
  return { settings: normalizeSettings(raw), raw };
}

/** Listeners run when a normalized setting or any stored value (also one the schema does not know) changed. */
function publish(next: Settings, raw: RawSettings): void {
  const changed =
    (Object.keys(next) as (keyof Settings)[]).some((k) => next[k] !== current[k]) ||
    JSON.stringify(raw) !== JSON.stringify(currentRaw);
  current = next;
  currentRaw = raw;
  if (changed) listeners.forEach((fn) => fn(current));
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  ({ settings: current, raw: currentRaw } = read());
  try {
    globalThis.addEventListener?.("storage", (e: Event) => {
      const key = (e as StorageEvent).key;
      if (key === null || key === SETTINGS_KEY) {
        const r = read();
        publish(r.settings, r.raw);
      }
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
  const r = read();
  publish(r.settings, r.raw);
  return current;
}

/**
 * A value as stored, before normalization: for a value this app accepts but the shared schema does not list yet
 * (the schema reads it as its default). Callers validate it themselves.
 */
export function getRawSetting(key: string): unknown {
  ensureLoaded();
  return Object.hasOwn(currentRaw, key) ? currentRaw[key] : undefined;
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
  publish(normalizeSettings(merged), merged);
  return current;
}

/** Test hook: forget cached state so the next access re-reads storage. */
export function resetSettingsStoreForTests(): void {
  loaded = false;
  current = DEFAULT_SETTINGS;
  currentRaw = {};
  listeners.clear();
}
