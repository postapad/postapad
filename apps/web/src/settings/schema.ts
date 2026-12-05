// Settings schema, defaults, normalization and merge. Pure and DOM-free (unit-tested).
// One prefixed localStorage JSON object (shared-origin naming rule); unknown keys are always preserved (never delete user data).

export const SETTINGS_KEY = "postapad:settings";
/** Raw text that could not be parsed is copied here instead of being deleted (never delete user data). */
export const SETTINGS_CORRUPT_KEY = "postapad:settings:corrupt";

export const LANG_CODES = ["en", "ko"] as const; // must equal LANGS in ../i18n (tested)
export const THEME_MODES = ["system", "light", "dark"] as const;
export const UI_SCALES = [0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const; // interface size steps
export const SIDEBAR_WIDTH = { min: 180, max: 520, default: 260 } as const;
export const NOTE_SORTS = ["modified", "created", "title"] as const; // sidebar order (pinned notes always first)
export const FILENAME_MODES = ["title", "title-id", "date-title", "id"] as const; // docs/FORMAT.md

export type LangCode = (typeof LANG_CODES)[number];
export type ThemeMode = (typeof THEME_MODES)[number];
export type NoteSort = (typeof NOTE_SORTS)[number];
export type FilenameMode = (typeof FILENAME_MODES)[number];

export interface Settings {
  /** null = follow the browser language. */
  lang: LangCode | null;
  theme: ThemeMode;
  filenameMode: FilenameMode;
  /** Interface size factor, one of UI_SCALES. */
  uiScale: number;
  sidebarWidth: number;
  sidebarVisible: boolean;
  noteSort: NoteSort;
}

export const DEFAULT_SETTINGS: Readonly<Settings> = {
  lang: null,
  theme: "system",
  filenameMode: "title", // T1 {title}.md, docs/FORMAT.md 5.3
  uiScale: 1,
  sidebarWidth: SIDEBAR_WIDTH.default,
  sidebarVisible: true,
  noteSort: "modified",
};

/** Renamed option ids: never drop an old id, add a row here. */
export const LEGACY_THEMES: Readonly<Record<string, ThemeMode>> = { auto: "system" };

const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === "string" && (list as readonly string[]).includes(v);

export const clampSidebarWidth = (w: number): number =>
  Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, Math.round(w)));

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export type RawSettings = Record<string, unknown>;

export interface ParsedRaw {
  raw: RawSettings;
  /** True when the text existed but was not a JSON object: the caller must back it up before overwriting. */
  corrupt: boolean;
}

export function parseRaw(json: string | null | undefined): ParsedRaw {
  if (json === null || json === undefined || json === "") return { raw: {}, corrupt: false };
  try {
    const v: unknown = JSON.parse(json);
    if (v && typeof v === "object" && !Array.isArray(v))
      return { raw: v as RawSettings, corrupt: false };
  } catch {
    /* fall through */
  }
  return { raw: {}, corrupt: true };
}

/** Every field validated individually; invalid -> default. */
export function normalizeSettings(raw: RawSettings): Settings {
  const d = DEFAULT_SETTINGS;
  const theme = oneOf(THEME_MODES, raw.theme)
    ? raw.theme
    : typeof raw.theme === "string" && Object.hasOwn(LEGACY_THEMES, raw.theme)
      ? LEGACY_THEMES[raw.theme]!
      : d.theme;
  return {
    lang: oneOf(LANG_CODES, raw.lang) ? raw.lang : d.lang,
    theme,
    filenameMode: oneOf(FILENAME_MODES, raw.filenameMode) ? raw.filenameMode : d.filenameMode,
    uiScale:
      isNum(raw.uiScale) && (UI_SCALES as readonly number[]).includes(raw.uiScale)
        ? raw.uiScale
        : d.uiScale,
    sidebarWidth: isNum(raw.sidebarWidth) ? clampSidebarWidth(raw.sidebarWidth) : d.sidebarWidth,
    sidebarVisible: typeof raw.sidebarVisible === "boolean" ? raw.sidebarVisible : d.sidebarVisible,
    noteSort: oneOf(NOTE_SORTS, raw.noteSort) ? raw.noteSort : d.noteSort,
  };
}

/** Read-modify-write on the raw object: null deletes a key, undefined is skipped, unknown keys kept. */
export function mergeRaw(raw: RawSettings, patch: Partial<Record<string, unknown>>): RawSettings {
  const out: RawSettings = { ...raw };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

export function mergeIntoRawText(
  json: string | null | undefined,
  patch: Partial<Record<string, unknown>>,
): string {
  return JSON.stringify(mergeRaw(parseRaw(json).raw, patch));
}
