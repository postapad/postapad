// Settings schema, defaults, normalization and merge. Pure and DOM-free (unit-tested); shared by web, CLI and desktop.
// Storage I/O, the reactive store and apply-effects live in each app.
// One prefixed localStorage JSON object (shared-origin naming rule); unknown keys are always preserved (never delete user data).

import { newAiSettings, normalizeAiSettings } from "../ai/config";
import type { AiSettings } from "../ai/types";
import { isUlid } from "../format/ulid";
import { DEFAULT_LAYOUT, normalizeLayout, type Layout } from "../layout/layout";
import {
  normalizeGroupNoteSort,
  normalizeGroupOrder,
  normalizeGroupPins,
  normalizeNoteIdList,
  normalizeNoteRowMode,
  type GroupNoteSort,
  type NoteRowMode,
} from "./group-prefs";
import {
  DEFAULT_NOTE_LIST_FIELDS,
  DEFAULT_NOTE_LIST_PANES,
  normalizeNoteListDual,
  normalizeNoteListFields,
  normalizeNoteListPanes,
  type NoteListDual,
  type NoteListField,
  type NoteListPanes,
} from "./note-list";

export const SETTINGS_KEY = "postapad:settings";
/** Raw text that could not be parsed is copied here instead of being deleted (never delete user data). */
export const SETTINGS_CORRUPT_KEY = "postapad:settings:corrupt";

export const LANG_CODES = ["en", "ko"] as const; // the web tests that it equals its UI languages
export const THEME_MODES = ["system", "light", "dark"] as const;
/** The only accent list. public/theme-boot.js cannot import it; a web test asserts its copy equals this. */
export const ACCENT_IDS = ["blue", "green", "purple", "orange", "rose", "gray", "mono"] as const;
/** UI style axis (<html data-style>): "classic" is the original look. public/theme-boot.js keeps a copy; a web test asserts equality. */
export const UI_STYLES = ["classic", "cubical"] as const;
/** Text size factor (--font-scale). Any stored number in the range is valid; the dialog offers these steps. */
export const FONT_SCALE = { min: 0.8, max: 2, default: 1 } as const;
export const FONT_SCALE_STEPS = [0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;
export const UI_SCALES = [0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const; // interface size steps
export const SIDEBAR_WIDTH = { min: 180, max: 900, default: 260 } as const;
/** Where the AI panel lives: under the editor, in a column at the right, or in a window of its own. */
export const AI_PANEL_POSITIONS = ["bottom", "right", "window"] as const;
/** The two places in the main window the AI panel can dock to (where it returns when its window closes). */
export const AI_PANEL_DOCKS = ["bottom", "right"] as const;
export const AI_PANEL_TABS = ["tasks", "chat", "ideas"] as const;
/** Width of the AI panel in the right column (layout px). */
export const AI_PANEL_WIDTH = { min: 280, max: 720, default: 380 } as const;
export const NOTE_SORTS = ["modified", "created", "title", "due"] as const; // sidebar order (pinned notes always first)
/** Detached note windows: "reuse" shows the next note in the window that is already open, "several" opens one window per note. */
export const NOTE_WINDOW_MODES = ["reuse", "several"] as const;
export const FILENAME_MODES = ["title", "title-id", "date-title", "id"] as const; // docs/FORMAT.md
/**
 * "markdown" = Markdown source; "formatted" = live preview (markers shown only where the cursor is); "full" = WYSIWYG
 * (every marker hidden wherever the cursor is). All three show the same stored text.
 */
export const EDITOR_MODES = ["markdown", "formatted", "full"] as const;
/**
 * Formatted view: width of one list nesting level, in em. 0 = the whitespace as typed (the default look). Display
 * only: the note text keeps its spaces.
 */
export const LIST_INDENTS = [0, 1, 1.5, 2, 3] as const;

export const LABEL_COLORS = ["red", "orange", "yellow", "green", "blue", "purple", "gray"] as const;
export type LabelColor = (typeof LABEL_COLORS)[number];
/** A defined label: `[name]` in a note body is a label only when its name is in this set (docs/FORMAT.md 6.2). */
export interface LabelDef {
  name: string;
  color: LabelColor;
}
/** Starter set, used until the user defines their own. Order = shortcut slots. */
export const DEFAULT_LABELS: readonly LabelDef[] = [
  { name: "중요", color: "red" },
  { name: "긴급", color: "orange" },
  { name: "확인", color: "blue" },
];

export type LangCode = (typeof LANG_CODES)[number];
export type ThemeMode = (typeof THEME_MODES)[number];
export type UiStyle = (typeof UI_STYLES)[number];
export type AccentId = (typeof ACCENT_IDS)[number];
export type NoteSort = (typeof NOTE_SORTS)[number];
export type NoteWindowMode = (typeof NOTE_WINDOW_MODES)[number];
export type FilenameMode = (typeof FILENAME_MODES)[number];
export type EditorModeSetting = (typeof EDITOR_MODES)[number];
export type ListIndent = (typeof LIST_INDENTS)[number];
export type AiPanelPosition = (typeof AI_PANEL_POSITIONS)[number];
export type AiPanelDock = (typeof AI_PANEL_DOCKS)[number];
export type AiPanelTab = (typeof AI_PANEL_TABS)[number];

/** Most relay servers a device keeps in its list. */
export const MAX_RELAYS = 8;
/** Longest relay address kept. */
export const MAX_RELAY_URL_LENGTH = 512;

/** One relay server the user added. Never holds a token: an access token is a secret and lives in the key store. */
export interface RelaySetting {
  /** `wss://...` (or loopback `ws://...`) address; the app checks it again before every connection. */
  url: string;
  /** Only enabled relays are contacted. A relay is off until the user turns it on. */
  enabled: boolean;
}

/** Sharing settings (device-wide). No relay exists by default, so nothing is contacted until the user adds one. */
export interface ShareSettings {
  relays: RelaySetting[];
  /** Stay reachable for paired devices while the app is open. Off by default: nothing connects until asked. */
  receive: boolean;
}

export function newShareSettings(): ShareSettings {
  return { relays: [], receive: false };
}

/** Roles the desktop's remote access offers for an invite (the desktop user is the only owner). */
export const REMOTE_INVITE_ROLES = ["editor", "viewer"] as const;
export type RemoteInviteRole = (typeof REMOTE_INVITE_ROLES)[number];
/** Invite lifetimes offered, in minutes (the server's default is 10, its maximum 7 days). */
export const REMOTE_INVITE_TTLS = [10, 60, 1440] as const;

/**
 * The defaults of the desktop's Remote access page (device-wide). Only what an invite starts with: whether the server
 * runs, where it listens and its port are kept by the desktop shell per vault, never here, so importing settings can
 * never open a network port.
 */
export interface RemoteAccessSettings {
  inviteRole: RemoteInviteRole;
  inviteTtlMinutes: number;
  /**
   * Also listen on the relay rooms of paired devices while remote access runs, so a paired device that is a member
   * can open the vault without a network address. Off by default (it keeps this app in those rooms).
   */
  viaRelay: boolean;
}

export function newRemoteAccessSettings(): RemoteAccessSettings {
  return { inviteRole: "editor", inviteTtlMinutes: 10, viaRelay: false };
}

export function normalizeRemoteAccessSettings(v: unknown): RemoteAccessSettings {
  const d = newRemoteAccessSettings();
  const obj = v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null;
  const role = obj?.inviteRole;
  const ttl = obj?.inviteTtlMinutes;
  return {
    inviteRole: (REMOTE_INVITE_ROLES as readonly unknown[]).includes(role)
      ? (role as RemoteInviteRole)
      : d.inviteRole,
    inviteTtlMinutes: (REMOTE_INVITE_TTLS as readonly unknown[]).includes(ttl)
      ? (ttl as number)
      : d.inviteTtlMinutes,
    viaRelay: obj?.viaRelay === true,
  };
}

/** Keeps well-formed relay entries (text address of a sane length, no duplicates, at most MAX_RELAYS). */
export function normalizeShareSettings(v: unknown): ShareSettings {
  const out: RelaySetting[] = [];
  const obj = v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null;
  const raw = obj ? obj.relays : null;
  if (Array.isArray(raw)) {
    const seen = new Set<string>();
    for (const e of raw) {
      if (out.length >= MAX_RELAYS) break;
      if (e === null || typeof e !== "object") continue;
      const { url, enabled } = e as Record<string, unknown>;
      if (typeof url !== "string" || url.length === 0 || url.length > MAX_RELAY_URL_LENGTH)
        continue;
      if (!/^wss?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      out.push({ url, enabled: enabled === true });
    }
  }
  return { relays: out, receive: obj?.receive === true };
}

export interface Settings {
  /** null = follow the browser language. */
  lang: LangCode | null;
  theme: ThemeMode;
  accent: AccentId;
  /** UI style (shapes, density, depth); independent of theme and accent. */
  uiStyle: UiStyle;
  highContrast: boolean;
  /** Text size factor, FONT_SCALE.min..max. */
  fontScale: number;
  filenameMode: FilenameMode;
  /** Interface size factor, one of UI_SCALES. */
  uiScale: number;
  sidebarWidth: number;
  sidebarVisible: boolean;
  /** How "open in a new window" treats note windows that are already open. */
  noteWindowMode: NoteWindowMode;
  /** Where the AI panel is shown on this device. */
  aiPanelPosition: AiPanelPosition;
  /** The docked place the AI panel goes back to when its own window closes. */
  aiPanelDock: AiPanelDock;
  /** Which tab of the AI panel is shown on this device. */
  aiPanelTab: AiPanelTab;
  /** Width of the AI panel in the right column, AI_PANEL_WIDTH.min..max. */
  aiPanelWidth: number;
  /** Which panes sit in which slot or in a window of their own, on this device. */
  layout: Layout;
  noteSort: NoteSort;
  /** Flips the natural direction of `noteSort` in the flat note list (newest first / A to Z by default). */
  noteSortReverse: boolean;
  /** Order of the notes inside a group of the sidebar tree. */
  groupNoteSort: GroupNoteSort;
  /** Pinned groups: path -> priority (a higher number sits higher). */
  groupPins: Record<string, number>;
  /** Notes folded away in their group ("low attention"; upper-case ids). */
  groupLowNotes: string[];
  /** The user's own note order per group (used by the "manual" sort; upper-case ids). */
  groupNoteOrder: Record<string, string[]>;
  /** Sidebar note rows: one line, or with group and dates. */
  noteRowMode: NoteRowMode;
  /** Which list each pane of the wide sidebar shows. */
  noteListPanes: NoteListPanes;
  /** The facts a row shows under its title in the panes that list every note. */
  noteListFields: NoteListField[];
  /** Two panes when the sidebar is wide (`auto`), or always one list (`off`). */
  noteListDual: NoteListDual;
  /** Sort of the right pane (the left pane uses `noteSort`). */
  noteSortRight: NoteSort;
  noteSortRightReverse: boolean;
  /** Group overview pages: list the overview note first in its group; sort of its "Notes in this group" list. */
  groupOverviewFirst: boolean;
  overviewNotesSort: NoteSort;
  overviewNotesSortReverse: boolean;
  /** The defined label set (names unique after NFC, no brackets/newlines). */
  labels: LabelDef[];
  editorMode: EditorModeSetting;
  /** Formatted view: em per list nesting level; 0 = the whitespace as typed. */
  listIndent: ListIndent;
  /** Link preview cards (the link's own text and site name; nothing is fetched). Off by default (opt-in). */
  linkPreview: boolean;
  /** Click-to-load video players for allowlisted sites. Off by default (opt-in; loading one contacts that site). */
  embeds: boolean;
  /** Show an image attachment as a picture under its file chip (Formatted and Document modes). */
  imagePreview: boolean;
  /** Draw `$x$` / `$$x$$` as math (display only; the note text never changes). */
  mathRendering: boolean;
  /** Local revision history for every note of this vault (off by default; docs/STORAGE.md §3 Revisions). */
  revisionHistory: boolean;
  /** Notes that keep a revision history while `revisionHistory` is off (upper-case ids, no duplicates). */
  revisionNotes: string[];
  /**
   * Tamper-evident history: this device appends every revision event of the vault to its hash-chained ledger
   * (docs/LEDGER.md). Off by default; turning it on records the existing revisions as backfill.
   */
  tamperEvidentHistory: boolean;
  /**
   * How block note embeds (`![[ID|text]]`) are drawn in the editor: `inline` shows the other note in a box, `link`
   * shows a one-line link. A view setting of this device only; the note text is never changed.
   */
  noteEmbedDisplay: "inline" | "link";
  /**
   * With `noteEmbedDisplay` "inline": a block note embed is drawn as an editor of the embedded note itself, and what is
   * typed there is saved to that note (never into the note that embeds it). Off: a read-only box. View setting of this
   * device only.
   */
  noteEmbedEdit: boolean;
  /** Show the raw YAML frontmatter block in the editor (off: it is hidden and edited in the properties panel). */
  showFrontmatter: boolean;
  /** Write the time next to a checkbox or label when it is checked or resolved (docs/FORMAT.md 6.4). On by default. */
  resolveStamps: boolean;
  /** Desktop app: ask GitHub Releases for a newer installer at start. Off by default (opt-in network request). */
  checkUpdatesOnStart: boolean;
  /**
   * AI providers and choices (device-wide). Default: off with no provider, so no AI UI is shown and nothing is sent.
   * Never holds a key: keys live in the platform key store.
   */
  ai: AiSettings;
  /** Sharing: the relay servers the user added (device-wide). None by default. */
  share: ShareSettings;
  /** Desktop remote access: invite defaults only (device-wide). */
  remoteAccess: RemoteAccessSettings;
  /** Open the notes dashboard when the app starts. Device-wide; off by default. */
  dashboardOnStart: boolean;
  /**
   * Remove a new note of the main window that was never typed into when the user moves on to another note
   * (on by default; device-wide). Only a note with no content, history, attachments or links ever goes.
   */
  discardUntouchedNewNotes: boolean;
  /** Move notes that never had any content to the Trash when the app starts (off by default; device-wide). */
  pruneEmptyNotes: boolean;
  /** Remind of due dates on this device (off by default; the notified list is device-local, never in notes). */
  reminders: boolean;
  /** Show the item text in a reminder notification (off: a generic line). */
  reminderShowText: boolean;
  /** Notes to edit per week (integer 1..MAX_DASHBOARD_GOAL); null = no goal. Per profile. */
  dashboardWeeklyGoal: number | null;
  /**
   * Several windows of this device may show and edit one note at the same time (they share it live); off: one
   * window edits a note and the others show it read-only until they take it over. Device-wide; off by default.
   */
  windowsShareNotes: boolean;
}

/** Largest weekly goal accepted. */
export const MAX_DASHBOARD_GOAL = 10_000;

export const DEFAULT_SETTINGS: Readonly<Settings> = {
  lang: null,
  theme: "system",
  accent: "mono",
  uiStyle: "cubical",
  highContrast: false,
  fontScale: FONT_SCALE.default,
  filenameMode: "title", // T1 {title}.md, docs/FORMAT.md 5.3
  uiScale: 1,
  sidebarWidth: SIDEBAR_WIDTH.default,
  sidebarVisible: true,
  noteWindowMode: "several",
  aiPanelPosition: "bottom",
  aiPanelDock: "bottom",
  aiPanelTab: "tasks",
  aiPanelWidth: AI_PANEL_WIDTH.default,
  layout: DEFAULT_LAYOUT,
  noteSort: "modified",
  noteSortReverse: false,
  groupNoteSort: "title-asc",
  groupPins: {},
  groupLowNotes: [],
  groupNoteOrder: {},
  noteRowMode: "compact",
  noteListPanes: { ...DEFAULT_NOTE_LIST_PANES },
  noteListFields: [...DEFAULT_NOTE_LIST_FIELDS],
  noteListDual: "auto",
  noteSortRight: "modified",
  noteSortRightReverse: false,
  groupOverviewFirst: true,
  overviewNotesSort: "modified",
  overviewNotesSortReverse: false,
  labels: DEFAULT_LABELS.map((l) => ({ ...l })),
  editorMode: "formatted",
  listIndent: 0,
  linkPreview: false,
  embeds: false,
  imagePreview: true,
  mathRendering: true,
  revisionHistory: false,
  revisionNotes: [],
  tamperEvidentHistory: false,
  noteEmbedDisplay: "inline",
  noteEmbedEdit: false,
  showFrontmatter: false,
  resolveStamps: true,
  checkUpdatesOnStart: false,
  ai: newAiSettings(),
  share: newShareSettings(),
  remoteAccess: newRemoteAccessSettings(),
  dashboardOnStart: false,
  windowsShareNotes: false,
  discardUntouchedNewNotes: true,
  pruneEmptyNotes: false,
  reminders: false,
  reminderShowText: true,
  dashboardWeeklyGoal: null,
};

/** Most note ids kept in `revisionNotes`; beyond that the vault-wide switch is the better tool. */
export const MAX_REVISION_NOTES = 10_000;

/** Valid note ids only, upper-case, first occurrence kept, at most MAX_REVISION_NOTES. */
export function normalizeRevisionNotes(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out = new Set<string>();
  for (const x of v as unknown[]) {
    if (isUlid(x)) out.add(x.toUpperCase());
    if (out.size >= MAX_REVISION_NOTES) break;
  }
  return [...out];
}

/** Renamed option ids: never drop an old id, add a row here. */
export const LEGACY_THEMES: Readonly<Record<string, ThemeMode>> = { auto: "system" };

const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T =>
  typeof v === "string" && (list as readonly string[]).includes(v);

export const clampSidebarWidth = (w: number): number =>
  Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, Math.round(w)));

export const clampAiPanelWidth = (w: number): number =>
  Math.min(AI_PANEL_WIDTH.max, Math.max(AI_PANEL_WIDTH.min, Math.round(w)));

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

const NAME_FORBIDDEN = new RegExp("[\\[\\]\\r\\n]");

/** Invalid entries and duplicates are dropped; a stored empty array stays empty (the user removed them all). */
export function normalizeLabels(v: unknown): LabelDef[] {
  if (!Array.isArray(v)) return DEFAULT_SETTINGS.labels.map((l) => ({ ...l }));
  const seen = new Set<string>();
  const out: LabelDef[] = [];
  for (const x of v as unknown[]) {
    if (!x || typeof x !== "object") continue;
    const { name, color } = x as { name?: unknown; color?: unknown };
    if (typeof name !== "string") continue;
    const n = name.normalize("NFC").trim();
    if (n === "" || NAME_FORBIDDEN.test(n) || seen.has(n)) continue;
    seen.add(n);
    out.push({ name: n, color: oneOf(LABEL_COLORS, color) ? color : "gray" });
  }
  return out;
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
    accent: oneOf(ACCENT_IDS, raw.accent) ? raw.accent : d.accent,
    uiStyle: oneOf(UI_STYLES, raw.uiStyle) ? raw.uiStyle : d.uiStyle,
    highContrast: typeof raw.highContrast === "boolean" ? raw.highContrast : d.highContrast,
    fontScale:
      isNum(raw.fontScale) && raw.fontScale >= FONT_SCALE.min && raw.fontScale <= FONT_SCALE.max
        ? raw.fontScale
        : d.fontScale,
    filenameMode: oneOf(FILENAME_MODES, raw.filenameMode) ? raw.filenameMode : d.filenameMode,
    uiScale:
      isNum(raw.uiScale) && (UI_SCALES as readonly number[]).includes(raw.uiScale)
        ? raw.uiScale
        : d.uiScale,
    sidebarWidth: isNum(raw.sidebarWidth) ? clampSidebarWidth(raw.sidebarWidth) : d.sidebarWidth,
    sidebarVisible: typeof raw.sidebarVisible === "boolean" ? raw.sidebarVisible : d.sidebarVisible,
    noteWindowMode: oneOf(NOTE_WINDOW_MODES, raw.noteWindowMode)
      ? raw.noteWindowMode
      : d.noteWindowMode,
    aiPanelPosition: oneOf(AI_PANEL_POSITIONS, raw.aiPanelPosition)
      ? raw.aiPanelPosition
      : d.aiPanelPosition,
    aiPanelDock: oneOf(AI_PANEL_DOCKS, raw.aiPanelDock) ? raw.aiPanelDock : d.aiPanelDock,
    aiPanelTab: oneOf(AI_PANEL_TABS, raw.aiPanelTab) ? raw.aiPanelTab : d.aiPanelTab,
    aiPanelWidth: isNum(raw.aiPanelWidth) ? clampAiPanelWidth(raw.aiPanelWidth) : d.aiPanelWidth,
    layout: normalizeLayout(raw.layout),
    noteSort: oneOf(NOTE_SORTS, raw.noteSort) ? raw.noteSort : d.noteSort,
    noteSortReverse: typeof raw.noteSortReverse === "boolean" ? raw.noteSortReverse : false,
    groupNoteSort: normalizeGroupNoteSort(raw.groupNoteSort),
    groupPins: normalizeGroupPins(raw.groupPins),
    groupLowNotes: normalizeNoteIdList(raw.groupLowNotes),
    groupNoteOrder: normalizeGroupOrder(raw.groupNoteOrder),
    noteRowMode: normalizeNoteRowMode(raw.noteRowMode),
    noteListPanes: normalizeNoteListPanes(raw.noteListPanes),
    noteListFields: normalizeNoteListFields(raw.noteListFields),
    noteListDual: normalizeNoteListDual(raw.noteListDual),
    noteSortRight: oneOf(NOTE_SORTS, raw.noteSortRight) ? raw.noteSortRight : d.noteSortRight,
    noteSortRightReverse:
      typeof raw.noteSortRightReverse === "boolean" ? raw.noteSortRightReverse : false,
    groupOverviewFirst: raw.groupOverviewFirst !== false,
    overviewNotesSort: oneOf(NOTE_SORTS, raw.overviewNotesSort)
      ? raw.overviewNotesSort
      : d.overviewNotesSort,
    overviewNotesSortReverse: raw.overviewNotesSortReverse === true,
    labels: normalizeLabels(raw.labels),
    editorMode: oneOf(EDITOR_MODES, raw.editorMode) ? raw.editorMode : d.editorMode,
    listIndent:
      isNum(raw.listIndent) && (LIST_INDENTS as readonly number[]).includes(raw.listIndent)
        ? (raw.listIndent as ListIndent)
        : d.listIndent,
    linkPreview: typeof raw.linkPreview === "boolean" ? raw.linkPreview : d.linkPreview,
    embeds: typeof raw.embeds === "boolean" ? raw.embeds : d.embeds,
    mathRendering: typeof raw.mathRendering === "boolean" ? raw.mathRendering : d.mathRendering,
    imagePreview: typeof raw.imagePreview === "boolean" ? raw.imagePreview : d.imagePreview,
    revisionHistory:
      typeof raw.revisionHistory === "boolean" ? raw.revisionHistory : d.revisionHistory,
    revisionNotes: normalizeRevisionNotes(raw.revisionNotes),
    tamperEvidentHistory:
      typeof raw.tamperEvidentHistory === "boolean"
        ? raw.tamperEvidentHistory
        : d.tamperEvidentHistory,
    noteEmbedDisplay: raw.noteEmbedDisplay === "link" ? "link" : "inline",
    noteEmbedEdit: raw.noteEmbedEdit === true,
    showFrontmatter:
      typeof raw.showFrontmatter === "boolean" ? raw.showFrontmatter : d.showFrontmatter,
    resolveStamps: typeof raw.resolveStamps === "boolean" ? raw.resolveStamps : d.resolveStamps,
    checkUpdatesOnStart:
      typeof raw.checkUpdatesOnStart === "boolean"
        ? raw.checkUpdatesOnStart
        : d.checkUpdatesOnStart,
    ai: normalizeAiSettings(raw.ai),
    share: normalizeShareSettings(raw.share),
    remoteAccess: normalizeRemoteAccessSettings(raw.remoteAccess),
    reminders: typeof raw.reminders === "boolean" ? raw.reminders : d.reminders,
    reminderShowText:
      typeof raw.reminderShowText === "boolean" ? raw.reminderShowText : d.reminderShowText,
    dashboardOnStart:
      typeof raw.dashboardOnStart === "boolean" ? raw.dashboardOnStart : d.dashboardOnStart,
    windowsShareNotes:
      typeof raw.windowsShareNotes === "boolean" ? raw.windowsShareNotes : d.windowsShareNotes,
    pruneEmptyNotes:
      typeof raw.pruneEmptyNotes === "boolean" ? raw.pruneEmptyNotes : d.pruneEmptyNotes,
    discardUntouchedNewNotes:
      typeof raw.discardUntouchedNewNotes === "boolean"
        ? raw.discardUntouchedNewNotes
        : d.discardUntouchedNewNotes,
    dashboardWeeklyGoal:
      isNum(raw.dashboardWeeklyGoal) &&
      Number.isInteger(raw.dashboardWeeklyGoal) &&
      raw.dashboardWeeklyGoal >= 1 &&
      raw.dashboardWeeklyGoal <= MAX_DASHBOARD_GOAL
        ? raw.dashboardWeeklyGoal
        : d.dashboardWeeklyGoal,
  };
}

/** Read-modify-write on the raw object: null deletes a key, undefined is skipped, unknown keys kept. */
export function mergeRaw(raw: RawSettings, patch: Partial<Record<string, unknown>>): RawSettings {
  const out: RawSettings = { ...raw };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v === null) Reflect.deleteProperty(out, k);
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

/**
 * Settings that belong to one profile (its notes' naming, order, labels, revisions, stamps). Everything else
 * (appearance, language, layout, editor mode, link preview, embeds) is device-wide and shared by all profiles.
 */
export const PROFILE_SETTING_FIELDS = [
  "filenameMode",
  "noteSort",
  "noteSortReverse",
  "groupNoteSort",
  "groupPins",
  "groupLowNotes",
  "groupNoteOrder",
  "noteRowMode",
  "noteListPanes",
  "noteListFields",
  "noteListDual",
  "noteSortRight",
  "noteSortRightReverse",
  "groupOverviewFirst",
  "overviewNotesSort",
  "overviewNotesSortReverse",
  "labels",
  "revisionHistory",
  "revisionNotes",
  "tamperEvidentHistory",
  "resolveStamps",
  "showFrontmatter",
  "dashboardWeeklyGoal",
] as const;

const PROFILE_FIELD_SET: ReadonlySet<string> = new Set(PROFILE_SETTING_FIELDS);

/** Splits a settings object (normalized or raw) into device-wide and per-profile parts; unknown keys go to `device`. */
export function splitSettings(s: Record<string, unknown>): {
  device: Record<string, unknown>;
  profile: Record<string, unknown>;
} {
  const device: Record<string, unknown> = {};
  const profile: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) (PROFILE_FIELD_SET.has(k) ? profile : device)[k] = v;
  return { device, profile };
}

/** Inverse of `splitSettings`. Profile fields found in `device` (or the reverse) are ignored. */
export function joinSettings(
  device: Record<string, unknown>,
  profile: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(device)) if (!PROFILE_FIELD_SET.has(k)) out[k] = v;
  for (const [k, v] of Object.entries(profile)) if (PROFILE_FIELD_SET.has(k)) out[k] = v;
  return out;
}

export function isProfileSettingField(key: string): boolean {
  return PROFILE_FIELD_SET.has(key);
}
