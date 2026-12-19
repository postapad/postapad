// Plugin manifest (`manifest.json`, manifestVersion 1): types and a pure validator
// (docs/PLUGINS.md section 3).

import { isNetOrigin, isPermission, PERMISSION_INFO, type Permission } from "./permissions";
import { hasControlChars, isPlainObject, toBase64, utf8Length } from "./util";
import { isAvailableIn, MANIFEST_VERSION, parseApiVersion } from "./version";

/** Size caps of a plugin package. */
export const LIMITS = {
  /** `manifest.json`, UTF-8 bytes. */
  manifestBytes: 64 * 1024,
  /** Sum of all files listed in `files` (uncompressed). */
  bundleBytes: 10 * 1024 * 1024,
  /** Entries in `files`. */
  files: 200,
  /** Characters of a file path in `files`. */
  pathLength: 200,
  /** Entries per contribution kind (`views`, `commands`, …). */
  contributionsPerKind: 50,
  /** Network origins in `net`. */
  netOrigins: 20,
  /** Languages in one localized string. */
  languages: 50,
  /** One contributed skill file, bytes. */
  skillBytes: 64 * 1024,
} as const;

/** Ids that only Postapad-signed packages may use. */
export const RESERVED_PLUGIN_IDS: readonly string[] = [
  "cat",
  "kanban",
  "gantt",
  "stickies",
  "ots-anchor",
  "postapad",
  "core",
  "app",
  "host",
  "plugin",
  "plugins",
  "system",
];

/** Host menus a plugin command may be placed in. */
export const COMMAND_MENUS = ["file", "edit", "view", "notes", "insert", "help"] as const;
export type CommandMenu = (typeof COMMAND_MENUS)[number];

/** Places a view can be shown: the right-hand side slot or a whole pane. */
export const VIEW_PLACEMENTS = ["side", "pane"] as const;
export type ViewPlacement = (typeof VIEW_PLACEMENTS)[number];

/** Host slots a panel may fill. */
export const SLOTS = ["sidebar.bottom"] as const;
export type SlotName = (typeof SLOTS)[number];

/** UI string by language tag; `en` is required. */
export type LocalizedString = { en: string } & Partial<Record<string, string>>;

/** Icons a plugin may name for its top-bar button; all exist in the app's built-in icon set. */
export const TOOLBAR_ICON_NAMES = [
  "plugin",
  "board",
  "calendar",
  "folder",
  "label",
  "pin",
  "pencil",
  "search",
  "clock",
  "list",
  "overview",
  "link",
  "code",
  "palette",
  "paperclip",
  "archive",
  "check",
  "download",
  "settings",
  "bullet",
  "task",
  "quote",
] as const;
export type ToolbarIconName = (typeof TOOLBAR_ICON_NAMES)[number];

/** A top-bar icon: a built-in name, or stroke path data drawn on a 24 x 24 grid. */
export type ToolbarIcon = ToolbarIconName | { path: string };

/** Longest path data accepted for a top-bar icon. */
export const TOOLBAR_ICON_PATH_MAX = 400;
const ICON_PATH_RE = /^[Mm][MmLlHhVvCcSsQqTtAaZz0-9eE+\-., \t\r\n]*$/;

/** Whether `v` is a valid top-bar icon value (a built-in name or `{ path }` with plain path data only). */
export function isToolbarIcon(v: unknown): v is ToolbarIcon {
  if (typeof v === "string") return (TOOLBAR_ICON_NAMES as readonly string[]).includes(v);
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  return (
    keys.length === 1 &&
    keys[0] === "path" &&
    typeof v.path === "string" &&
    v.path.length <= TOOLBAR_ICON_PATH_MAX &&
    ICON_PATH_RE.test(v.path)
  );
}

export interface ViewContribution {
  id: string;
  title: LocalizedString;
  placement: ViewPlacement[];
  /** API 1.2: the app shows a top-bar button for this view that opens and closes it. */
  toolbar?: boolean;
  /** API 1.2: the icon of the top-bar button (with `toolbar: true`); the generic plugin glyph when missing. */
  icon?: ToolbarIcon;
}

/** API 1.2: a settings page the plugin draws itself, opened from Settings > Plugins. */
export interface SettingsContribution {
  /** Heading of the page; the plugin's name when missing. */
  title?: LocalizedString;
}

export interface CommandContribution {
  id: string;
  title: LocalizedString;
  menu?: CommandMenu;
}

export interface ImporterContribution {
  id: string;
  title: LocalizedString;
  /** Lower-case file extensions with the dot, e.g. `".enex"`. */
  extensions: string[];
}

export interface ExporterContribution {
  id: string;
  title: LocalizedString;
  /** Extension of the produced file, e.g. `".enex"`. */
  extension: string;
}

export interface SlotContribution {
  id: string;
  slot: SlotName;
  title: LocalizedString;
}

export interface SkillContribution {
  id: string;
  title: LocalizedString;
  /** A `.md` file listed in `files`. */
  file: string;
}

export interface Contributions {
  views: ViewContribution[];
  commands: CommandContribution[];
  importers: ImporterContribution[];
  exporters: ExporterContribution[];
  slots: SlotContribution[];
  skills: SkillContribution[];
  /** API 1.2; absent when the plugin has no settings page. */
  settings?: SettingsContribution;
  /**
   * API 1.2: `true` asks the app to keep the plugin's hidden `background` frame running while the plugin is enabled
   * and granted its network origins (it needs the `net` permission), not only when a command needs it. Absent: false.
   */
  background?: boolean;
}

/** A place for one network origin that the user, not the manifest, chooses. */
export interface NetUserSlot {
  /** Lower-case id (`host`), at most 32 characters. */
  id: string;
  /** What the user is asked for, in the manifest's own words (1-64 characters): a string, or a map keyed by language with `en`. */
  label: string | LocalizedString;
}

export const NET_USER_SLOTS_MAX = 4;

export interface PluginManifest {
  manifestVersion: 1;
  id: string;
  name: LocalizedString;
  description: LocalizedString;
  version: string;
  api: string;
  publisher: string;
  license: string;
  main: string;
  permissions: Permission[];
  net: string[];
  /** Named slots for a network origin the user chooses (API 1.1); see `net.requestOrigin`. */
  netUser: NetUserSlot[];
  contributes: Contributions;
  /** Path → `sha256-<base64>` of the file bytes. */
  files: Record<string, string>;
}

export interface ManifestIssue {
  /** JSON path of the offending value, e.g. `contributes.views[0].id`. */
  path: string;
  message: string;
}

export type ManifestResult =
  | { ok: true; manifest: PluginManifest; warnings: ManifestIssue[] }
  | { ok: false; errors: ManifestIssue[]; warnings: ManifestIssue[] };

const TOP_KEYS = [
  "manifestVersion",
  "id",
  "name",
  "description",
  "version",
  "api",
  "publisher",
  "license",
  "main",
  "permissions",
  "net",
  "netUser",
  "contributes",
  "files",
] as const;

const CONTRIBUTION_KEYS = [
  "views",
  "commands",
  "importers",
  "exporters",
  "slots",
  "skills",
  "settings",
  "background",
] as const;

export const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{2,39}$/;
/** Local id of a contribution; the host namespaces it as `plugin.<pluginId>.<local>`. */
export const LOCAL_ID_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const LANG_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const HASH_RE = /^sha256-[A-Za-z0-9+/]{43}=$/;
const EXT_RE = /^\.[a-z0-9][a-z0-9.-]{0,15}$/;
/** Names that live next to the manifest in a package but are never listed in `files`. */
const PACKAGE_FILES = ["manifest.json", "signature"];

export function isPluginId(value: unknown): value is string {
  return typeof value === "string" && PLUGIN_ID_RE.test(value);
}

/** Host id of a contributed command or view. */
export function namespacedId(pluginId: string, localId: string): string {
  return `plugin.${pluginId}.${localId}`;
}

/**
 * A bundle file path: relative, `/`-separated, segments of `[A-Za-z0-9._-]`, no empty, `.` or `..`
 * segment, at most 200 characters.
 */
export function isBundlePath(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.pathLength) {
    return false;
  }
  return value
    .split("/")
    .every((seg) => /^[A-Za-z0-9._-]+$/.test(seg) && seg !== "." && seg !== "..");
}

class Collector {
  errors: ManifestIssue[] = [];
  warnings: ManifestIssue[] = [];
  error(path: string, message: string): void {
    this.errors.push({ path, message });
  }
  warn(path: string, message: string): void {
    this.warnings.push({ path, message });
  }
}

function checkText(c: Collector, path: string, value: unknown, max: number): value is string {
  if (typeof value !== "string" || value.trim() === "") {
    c.error(path, "must be a non-empty string");
    return false;
  }
  if (value.length > max) {
    c.error(path, `must be at most ${max} characters`);
    return false;
  }
  if (hasControlChars(value)) {
    c.error(path, "must not contain control characters");
    return false;
  }
  return true;
}

function checkLocalized(c: Collector, path: string, value: unknown, max: number): boolean {
  if (!isPlainObject(value)) {
    c.error(path, "must be an object keyed by language, with `en`");
    return false;
  }
  const keys = Object.keys(value);
  let ok = true;
  if (!("en" in value)) {
    c.error(path, "`en` is required");
    ok = false;
  }
  if (keys.length > LIMITS.languages) {
    c.error(path, `at most ${LIMITS.languages} languages`);
    return false;
  }
  for (const lang of keys) {
    if (!LANG_RE.test(lang)) {
      c.error(`${path}.${lang}`, "is not a language tag");
      ok = false;
      continue;
    }
    if (!checkText(c, `${path}.${lang}`, value[lang], max)) ok = false;
  }
  return ok;
}

function unknownKeys(
  c: Collector,
  path: string,
  obj: Record<string, unknown>,
  known: readonly string[],
) {
  for (const key of Object.keys(obj)) {
    if (!known.includes(key)) c.warn(path ? `${path}.${key}` : key, "unknown key, ignored");
  }
}

function checkList(
  c: Collector,
  path: string,
  value: unknown,
  each: (item: Record<string, unknown>, path: string) => void,
): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    c.error(path, "must be an array");
    return;
  }
  if (value.length > LIMITS.contributionsPerKind) {
    c.error(path, `at most ${LIMITS.contributionsPerKind} entries`);
    return;
  }
  const ids = new Set<string>();
  value.forEach((item: unknown, i) => {
    const p = `${path}[${i}]`;
    if (!isPlainObject(item)) {
      c.error(p, "must be an object");
      return;
    }
    if (typeof item.id !== "string" || !LOCAL_ID_RE.test(item.id)) {
      c.error(`${p}.id`, "must match [A-Za-z][A-Za-z0-9._-]{0,63}");
    } else if (ids.has(item.id)) {
      c.error(`${p}.id`, "duplicate id");
    } else ids.add(item.id);
    each(item, p);
  });
}

function newerThan12(api: unknown): boolean {
  return typeof api === "string" && parseApiVersion(api) !== null && isAvailableIn("1.2", api);
}

function checkContributions(c: Collector, value: unknown, files: Set<string>, api: unknown): void {
  if (value === undefined) return;
  if (!isPlainObject(value)) {
    c.error("contributes", "must be an object");
    return;
  }
  unknownKeys(c, "contributes", value, CONTRIBUTION_KEYS);
  checkList(c, "contributes.views", value.views, (v, p) => {
    unknownKeys(c, p, v, ["id", "title", "placement", "toolbar", "icon"]);
    checkLocalized(c, `${p}.title`, v.title, 60);
    if (v.toolbar !== undefined) {
      if (typeof v.toolbar !== "boolean") c.error(`${p}.toolbar`, "must be true or false");
      else if (!newerThan12(api)) c.error(`${p}.toolbar`, "needs api 1.2 or newer");
    }
    if (v.icon !== undefined) {
      if (!isToolbarIcon(v.icon))
        c.error(
          `${p}.icon`,
          `must be one of ${TOOLBAR_ICON_NAMES.join(", ")}, or { "path": "<svg path data, at most ${TOOLBAR_ICON_PATH_MAX} characters>" }`,
        );
      else if (!newerThan12(api)) c.error(`${p}.icon`, "needs api 1.2 or newer");
      else if (v.toolbar !== true) c.error(`${p}.icon`, "needs toolbar: true");
    }
    const placement = v.placement;
    if (
      !Array.isArray(placement) ||
      placement.length === 0 ||
      !placement.every((x) => (VIEW_PLACEMENTS as readonly unknown[]).includes(x)) ||
      new Set(placement).size !== placement.length
    ) {
      c.error(`${p}.placement`, `must be a non-empty list of ${VIEW_PLACEMENTS.join(", ")}`);
    }
  });
  checkList(c, "contributes.commands", value.commands, (v, p) => {
    unknownKeys(c, p, v, ["id", "title", "menu"]);
    checkLocalized(c, `${p}.title`, v.title, 80);
    if (v.menu !== undefined && !(COMMAND_MENUS as readonly unknown[]).includes(v.menu)) {
      c.error(`${p}.menu`, `must be one of ${COMMAND_MENUS.join(", ")}`);
    }
  });
  checkList(c, "contributes.importers", value.importers, (v, p) => {
    unknownKeys(c, p, v, ["id", "title", "extensions"]);
    checkLocalized(c, `${p}.title`, v.title, 80);
    const ext = v.extensions;
    if (
      !Array.isArray(ext) ||
      ext.length === 0 ||
      ext.length > 20 ||
      !ext.every((e) => typeof e === "string" && EXT_RE.test(e))
    ) {
      c.error(`${p}.extensions`, 'must be 1-20 lower-case extensions such as ".enex"');
    }
  });
  checkList(c, "contributes.exporters", value.exporters, (v, p) => {
    unknownKeys(c, p, v, ["id", "title", "extension"]);
    checkLocalized(c, `${p}.title`, v.title, 80);
    if (typeof v.extension !== "string" || !EXT_RE.test(v.extension)) {
      c.error(`${p}.extension`, 'must be a lower-case extension such as ".enex"');
    }
  });
  checkList(c, "contributes.slots", value.slots, (v, p) => {
    unknownKeys(c, p, v, ["id", "slot", "title"]);
    checkLocalized(c, `${p}.title`, v.title, 60);
    if (!(SLOTS as readonly unknown[]).includes(v.slot)) {
      c.error(`${p}.slot`, `must be one of ${SLOTS.join(", ")}`);
    }
  });
  if (value.settings !== undefined) {
    const s = value.settings;
    if (!isPlainObject(s)) c.error("contributes.settings", "must be an object");
    else {
      unknownKeys(c, "contributes.settings", s, ["title"]);
      if (!newerThan12(api)) c.error("contributes.settings", "needs api 1.2 or newer");
      if (s.title !== undefined) checkLocalized(c, "contributes.settings.title", s.title, 60);
    }
  }
  if (value.background !== undefined) {
    if (typeof value.background !== "boolean")
      c.error("contributes.background", "must be true or false");
    else if (value.background) {
      if (!newerThan12(api)) c.error("contributes.background", "needs api 1.2 or newer");
    }
  }
  const usedSkillFiles = new Set<string>();
  checkList(c, "contributes.skills", value.skills, (v, p) => {
    unknownKeys(c, p, v, ["id", "title", "file"]);
    checkLocalized(c, `${p}.title`, v.title, 80);
    if (typeof v.file !== "string" || !v.file.endsWith(".md") || !files.has(v.file)) {
      c.error(`${p}.file`, "must be a .md file listed in `files`");
    } else if (usedSkillFiles.has(v.file)) {
      c.error(`${p}.file`, "is already used by another skill");
    } else usedSkillFiles.add(v.file);
  });
}

function normalizeContributions(value: unknown): Contributions {
  const v = isPlainObject(value) ? value : {};
  const list = <T>(x: unknown): T[] => (Array.isArray(x) ? (x as T[]) : []);
  return {
    views: list<ViewContribution>(v.views),
    commands: list<CommandContribution>(v.commands),
    importers: list<ImporterContribution>(v.importers),
    exporters: list<ExporterContribution>(v.exporters),
    slots: list<SlotContribution>(v.slots),
    skills: list<SkillContribution>(v.skills),
    ...(isPlainObject(v.settings) ? { settings: v.settings } : {}),
    ...(v.background === true ? { background: true } : {}),
  };
}

/**
 * Validates a parsed manifest object. Unknown keys (top level, `contributes`, contribution entries) are
 * warnings, not errors, so a newer manifest still loads on an older host where the API allows it.
 * The result's `manifest` has every optional list filled in and no unknown keys.
 */
export function validateManifest(value: unknown): ManifestResult {
  const c = new Collector();
  if (!isPlainObject(value)) {
    c.error("", "manifest must be a JSON object");
    return { ok: false, errors: c.errors, warnings: c.warnings };
  }
  unknownKeys(c, "", value, TOP_KEYS);

  if (value.manifestVersion !== MANIFEST_VERSION) {
    c.error("manifestVersion", `must be ${MANIFEST_VERSION}`);
  }
  if (!isPluginId(value.id)) c.error("id", "must match [a-z][a-z0-9-]{2,39}");
  checkLocalized(c, "name", value.name, 60);
  checkLocalized(c, "description", value.description, 500);
  if (
    typeof value.version !== "string" ||
    !SEMVER_RE.test(value.version) ||
    value.version.length > 64
  ) {
    c.error("version", "must be a semantic version such as 1.0.0");
  }
  if (!parseApiVersion(value.api)) c.error("api", 'must be "major.minor", e.g. "1.0"');
  checkText(c, "publisher", value.publisher, 64);
  checkText(c, "license", value.license, 64);

  // files
  const files = new Set<string>();
  if (!isPlainObject(value.files)) {
    c.error("files", "must be an object of path → sha256 hash");
  } else {
    const entries = Object.entries(value.files);
    if (entries.length === 0) c.error("files", "must list at least the main file");
    if (entries.length > LIMITS.files) c.error("files", `at most ${LIMITS.files} files`);
    const folded = new Set<string>();
    for (const [path, hash] of entries) {
      if (!isBundlePath(path)) c.error(`files.${path}`, "is not a safe relative path");
      else if (PACKAGE_FILES.includes(path)) c.error(`files.${path}`, "is reserved by the package");
      else if (folded.has(path.toLowerCase())) {
        c.error(`files.${path}`, "differs from another path only by case");
      }
      folded.add(path.toLowerCase());
      if (typeof hash !== "string" || !HASH_RE.test(hash)) {
        c.error(`files.${path}`, "must be sha256-<base64 of 32 bytes>");
      }
      files.add(path);
    }
  }

  if (typeof value.main !== "string" || !/\.m?js$/.test(value.main) || !files.has(value.main)) {
    c.error("main", "must be a .js or .mjs file listed in `files`");
  }

  // permissions + net
  const permissions: Permission[] = [];
  if (value.permissions !== undefined) {
    if (!Array.isArray(value.permissions)) c.error("permissions", "must be an array");
    else {
      value.permissions.forEach((p: unknown, i) => {
        if (!isPermission(p)) c.error(`permissions[${i}]`, "unknown permission");
        else if (permissions.includes(p)) c.error(`permissions[${i}]`, "duplicate permission");
        else {
          permissions.push(p);
          if (
            typeof value.api === "string" &&
            parseApiVersion(value.api) &&
            !isAvailableIn(PERMISSION_INFO[p].since, value.api)
          ) {
            c.error(`permissions[${i}]`, `needs api ${PERMISSION_INFO[p].since} or newer`);
          }
        }
      });
    }
  }
  const net: string[] = [];
  if (value.net !== undefined) {
    if (!Array.isArray(value.net)) c.error("net", "must be an array");
    else if (value.net.length > LIMITS.netOrigins)
      c.error("net", `at most ${LIMITS.netOrigins} origins`);
    else {
      value.net.forEach((o: unknown, i) => {
        if (!isNetOrigin(o)) {
          c.error(`net[${i}]`, "must be an https origin (http only for localhost), without a path");
        } else if (net.includes(o)) c.error(`net[${i}]`, "duplicate origin");
        else net.push(o);
      });
    }
  }
  const netUser: NetUserSlot[] = [];
  if (value.netUser !== undefined) {
    if (!Array.isArray(value.netUser) || value.netUser.length > NET_USER_SLOTS_MAX) {
      c.error("netUser", `must be an array of at most ${NET_USER_SLOTS_MAX} slots`);
    } else {
      if (typeof value.api === "string" && !isAvailableIn("1.1", value.api))
        c.error("netUser", "needs api 1.1 or newer");
      value.netUser.forEach((slot: unknown, i) => {
        const ok =
          isPlainObject(slot) &&
          Object.keys(slot).every((k) => k === "id" || k === "label") &&
          typeof slot.id === "string" &&
          /^[a-z][a-z0-9-]{0,31}$/.test(slot.id);
        if (!ok) {
          c.error(`netUser[${i}]`, "must be { id, label } with a lower-case id");
          return;
        }
        const label = slot.label;
        if (typeof label === "string") {
          if (!checkText(c, `netUser[${i}].label`, label, 64)) return;
        } else if (!checkLocalized(c, `netUser[${i}].label`, label, 64)) return;
        if (netUser.some((x) => x.id === slot.id)) c.error(`netUser[${i}]`, "duplicate id");
        else
          netUser.push({
            id: slot.id as string,
            label: typeof label === "string" ? label : { ...(label as LocalizedString) },
          });
      });
    }
  }
  if ((net.length > 0 || netUser.length > 0) && !permissions.includes("net")) {
    c.error("net", "origins need the `net` permission");
  }
  if (permissions.includes("net") && net.length === 0 && netUser.length === 0) {
    c.error("permissions", "`net` needs at least one origin in `net` or a slot in `netUser`");
  }

  checkContributions(c, value.contributes, files, value.api);
  const contributes = normalizeContributions(value.contributes);
  if (contributes.background && !permissions.includes("net")) {
    c.error("contributes.background", "needs the net permission");
  }
  if (contributes.importers.length > 0 && !permissions.includes("notes.create")) {
    c.error("contributes.importers", "importers need the `notes.create` permission");
  }
  // An exporter is handed the text of the notes the user picks, which is what `notes.read.text` grants.
  if (contributes.exporters.length > 0 && !permissions.includes("notes.read.text")) {
    c.error("contributes.exporters", "exporters need the `notes.read.text` permission");
  }

  if (c.errors.length > 0) return { ok: false, errors: c.errors, warnings: c.warnings };
  const v = value as Record<string, unknown> & {
    id: string;
    name: LocalizedString;
    description: LocalizedString;
    version: string;
    api: string;
    publisher: string;
    license: string;
    main: string;
    files: Record<string, string>;
  };
  return {
    ok: true,
    warnings: c.warnings,
    manifest: {
      manifestVersion: 1,
      id: v.id,
      name: v.name,
      description: v.description,
      version: v.version,
      api: v.api,
      publisher: v.publisher,
      license: v.license,
      main: v.main,
      permissions,
      net,
      netUser,
      contributes,
      files: { ...v.files },
    },
  };
}

type DecoderCtor = new (
  label: string,
  options: { fatal: boolean },
) => {
  decode(bytes: Uint8Array): string;
};

/**
 * Parses and validates `manifest.json` from its bytes (strict UTF-8, no BOM) or text. Enforces the
 * 64 KiB cap before parsing.
 */
export function parseManifest(input: Uint8Array | string): ManifestResult {
  const fail = (message: string): ManifestResult => ({
    ok: false,
    errors: [{ path: "", message }],
    warnings: [],
  });
  const size = typeof input === "string" ? utf8Length(input) : input.byteLength;
  if (size > LIMITS.manifestBytes)
    return fail(`manifest.json is larger than ${LIMITS.manifestBytes} bytes`);
  let text: string;
  if (typeof input === "string") text = input;
  else {
    const Decoder = (globalThis as { TextDecoder?: DecoderCtor }).TextDecoder;
    if (!Decoder) return fail("no UTF-8 decoder available");
    try {
      text = new Decoder("utf-8", { fatal: true }).decode(input);
    } catch {
      return fail("manifest.json is not valid UTF-8");
    }
  }
  if (text.startsWith("﻿")) return fail("manifest.json must not start with a byte order mark");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("manifest.json is not valid JSON");
  }
  return validateManifest(parsed);
}

export interface BundleIssue {
  path: string;
  message: string;
}

/**
 * Checks package contents against the manifest without hashing: every listed file present, no extra
 * files besides `manifest.json`, `signature` and `LICENSE`, total size within 10 MiB.
 */
export function checkBundleFiles(
  manifest: PluginManifest,
  present: ReadonlyMap<string, number>,
): BundleIssue[] {
  const issues: BundleIssue[] = [];
  let total = 0;
  for (const path of Object.keys(manifest.files)) {
    const size = present.get(path);
    if (size === undefined) issues.push({ path, message: "listed in `files` but missing" });
    else total += size;
  }
  for (const path of present.keys()) {
    if (!(path in manifest.files) && ![...PACKAGE_FILES, "LICENSE"].includes(path)) {
      issues.push({ path, message: "not listed in `files`" });
    }
  }
  for (const skill of manifest.contributes.skills) {
    const size = present.get(skill.file);
    if (size !== undefined && size > LIMITS.skillBytes) {
      issues.push({
        path: skill.file,
        message: `skill file is larger than ${LIMITS.skillBytes} bytes`,
      });
    }
  }
  if (total > LIMITS.bundleBytes) {
    issues.push({ path: "", message: `files total more than ${LIMITS.bundleBytes} bytes` });
  }
  if (present.size > LIMITS.files + 3) {
    issues.push({ path: "", message: `more than ${LIMITS.files} files` });
  }
  return issues;
}

export type Digest = (bytes: Uint8Array) => Promise<Uint8Array>;

interface SubtleLike {
  digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer>;
}

/** SHA-256 via WebCrypto (browsers, plugin frames, Node 20+). */
export const webCryptoSha256: Digest = async (bytes) => {
  const subtle = (globalThis as { crypto?: { subtle?: SubtleLike } }).crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto is not available");
  return new Uint8Array(await subtle.digest("SHA-256", bytes));
};

/** `sha256-<base64>` of the bytes, the form used in `files`. */
export async function fileHash(
  bytes: Uint8Array,
  digest: Digest = webCryptoSha256,
): Promise<string> {
  return `sha256-${toBase64(await digest(bytes))}`;
}

/**
 * Verifies a whole bundle: file list (checkBundleFiles) and every hash. The host loads nothing unless
 * this returns an empty list.
 */
export async function verifyBundle(
  manifest: PluginManifest,
  files: ReadonlyMap<string, Uint8Array>,
  digest: Digest = webCryptoSha256,
): Promise<BundleIssue[]> {
  const sizes = new Map([...files].map(([p, b]) => [p, b.byteLength]));
  const issues = checkBundleFiles(manifest, sizes);
  if (issues.length > 0) return issues;
  for (const [path, expected] of Object.entries(manifest.files)) {
    const actual = await fileHash(files.get(path)!, digest);
    if (actual !== expected) issues.push({ path, message: "hash does not match `files`" });
  }
  return issues;
}

/**
 * Whether a package may use its id: reserved ids need the Postapad plugin signature; an id that is
 * already installed needs the same signing key as the installed copy (unsigned matches unsigned only
 * when both are unsigned and the user confirms a replacement).
 */
export function checkInstallIdentity(input: {
  id: string;
  /** Key id of the verified signature, or null for an unsigned package. */
  signerKey: string | null;
  /** True when `signerKey` is the Postapad plugin key. */
  signedByPostapad: boolean;
  /** Installed copy of the same id, if any. */
  installed?: { signerKey: string | null };
}): { ok: true; replace: boolean } | { ok: false; reason: "reserved-id" | "different-signer" } {
  if (RESERVED_PLUGIN_IDS.includes(input.id) && !input.signedByPostapad) {
    return { ok: false, reason: "reserved-id" };
  }
  if (input.installed) {
    if (input.installed.signerKey !== input.signerKey)
      return { ok: false, reason: "different-signer" };
    return { ok: true, replace: true };
  }
  return { ok: true, replace: false };
}
