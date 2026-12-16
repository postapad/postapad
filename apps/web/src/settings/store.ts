// Reactive settings store over the `postapad:settings` localStorage key. The default profile keeps everything there;
// another profile keeps its content settings (labels, note order, file naming, revisions, stamps) under its own key and
// shares the device-wide ones (appearance, language, layout) with every profile.
// Writes are merge-safe (unknown keys kept). Unparseable stored text is backed up, never deleted.
import { optionalGlobal } from "../optional-env";
import {
  DEFAULT_SETTINGS,
  SETTINGS_CORRUPT_KEY,
  SETTINGS_KEY,
  joinSettings,
  mergeRaw,
  normalizeAiSettings,
  normalizeShareSettings,
  normalizeSettings,
  parseRaw,
  splitSettings,
  type RawSettings,
  type Settings,
} from "@postapad/core";
import { log } from "../debug/log";
import { isDefaultProfile, names } from "../profiles/active";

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

function readText(ls: Storage | undefined, key: string): string | null {
  try {
    return ls?.getItem(key) ?? null;
  } catch {
    return null; // unavailable
  }
}

/** The stored raw settings of the active profile: device fields plus (non-default profile) its own content fields. */
function readRawAll(ls: Storage | undefined): RawSettings {
  const text = readText(ls, SETTINGS_KEY);
  const { raw, corrupt } = parseRaw(text);
  if (corrupt && ls && text !== null) backupCorrupt(ls, text);
  if (isDefaultProfile()) return raw;
  const ptext = readText(ls, names().settings);
  const own = parseRaw(ptext);
  if (own.corrupt && ls && ptext !== null) backupCorrupt(ls, ptext);
  return joinSettings(splitSettings(raw).device, own.raw);
}

/** Re-read storage. A corrupt value is backed up but left in place until the next write. */
function read(): Settings {
  return normalizeSettings(readRawAll(storage()));
}

function publish(next: Settings): void {
  const changed = (Object.keys(next) as (keyof Settings)[]).some((k) => next[k] !== current[k]);
  current = next;
  if (changed) listeners.forEach((fn) => fn(current));
}

/** A stored AI block with fields outside the schema (key-shaped extras of an older build) is rewritten once, on load. */
function scrubStoredAi(): void {
  const raw = readRawAll(storage());
  if (!Object.hasOwn(raw, "ai")) return;
  if (JSON.stringify(normalizeAiSettings(raw.ai)) === JSON.stringify(raw.ai)) return;
  setSettings({ ai: raw.ai }); // setSettings rebuilds the block from its known fields before writing
}

function ensureLoaded(): void {
  if (loaded) return;
  loaded = true;
  current = read();
  scrubStoredAi();
  try {
    optionalGlobal.addEventListener?.("storage", (e: Event) => {
      const key = (e as StorageEvent).key;
      if (key === null || key === SETTINGS_KEY || key === names().settings) publish(read());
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

/** mergeRaw, except that a share patch keeps the stored share fields it does not name. */
function mergeWithShare(raw: RawSettings, patch: Partial<Record<string, unknown>>): RawSettings {
  const isObj = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (isObj(patch.share) && isObj(raw.share))
    return mergeRaw(raw, { ...patch, share: { ...raw.share, ...patch.share } });
  return mergeRaw(raw, patch);
}

/** Merge a patch into the stored object (unknown keys kept; null deletes a key). Memory-only if storage throws. */
export function setSettings(input: Partial<Record<string, unknown>>): Settings {
  ensureLoaded();
  // The AI block is rebuilt from its known fields, so a key-shaped extra on a provider is never written to storage.
  let patch = Object.hasOwn(input, "ai") ? { ...input, ai: normalizeAiSettings(input.ai) } : input;
  // Likewise the relay list: only well-formed entries are written.
  // Only the share fields the patch names are written, so setting one never resets another.
  if (Object.hasOwn(patch, "share")) {
    const given = patch.share;
    const clean = normalizeShareSettings(given) as unknown as Record<string, unknown>;
    const share =
      given !== null && typeof given === "object"
        ? Object.fromEntries(
            Object.keys(clean)
              .filter((k) => Object.hasOwn(given, k))
              .map((k) => [k, clean[k]]),
          )
        : clean;
    patch = { ...patch, share };
  }
  // The debug log: which settings changed and to what (objects only by name; secrets and text are masked by the log).
  log.info("settings", "set", {
    changes: Object.fromEntries(
      Object.entries(patch).map(([k, v]) => [
        k,
        v !== null && typeof v === "object" ? "[object]" : v,
      ]),
    ),
  });
  const ls = storage();
  const before = readRawAll(ls);
  const write = (key: string, p: Partial<Record<string, unknown>>): void => {
    const text = readText(ls, key);
    const { raw, corrupt } = parseRaw(text);
    if (corrupt && ls && text !== null) backupCorrupt(ls, text);
    try {
      ls?.setItem(key, JSON.stringify(mergeWithShare(raw, p)));
    } catch {
      /* keep the change in memory only */
    }
  };
  if (isDefaultProfile()) {
    write(SETTINGS_KEY, patch);
  } else {
    const { device, profile } = splitSettings(patch);
    if (Object.keys(device).length > 0) write(SETTINGS_KEY, device);
    if (Object.keys(profile).length > 0) write(names().settings, profile);
  }
  const merged = mergeWithShare(before, patch); // also right when a write failed (the change stays in memory)
  publish(normalizeSettings(merged));
  return current;
}

/** Test hook: forget cached state so the next access re-reads storage. */
export function resetSettingsStoreForTests(): void {
  loaded = false;
  current = DEFAULT_SETTINGS;
  listeners.clear();
}
