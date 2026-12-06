// Schema check of the signed web-layer manifest (`release.json` schema 2). Pure. The bytes are untrusted input until
// the signature verified, and even then every field is type-checked and capped: one failed rule rejects the manifest.
import { KNOWN_EXTENSIONS } from "../routing";
import { compareSemver, formatSemver, parseSemver } from "../update/version";

export const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const MAX_FILES = 5000;
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
export const MAX_NOTES = 500;
export const MAX_NOTE_CHARS = 20_000;
const MAX_PATH = 512;
const MAX_SHELL_API = 1000;

/** Files a web release contains that the desktop app never downloads or serves (no service worker, no hosting file). */
export const NEVER_SERVED: ReadonlySet<string> = new Set(["sw.js", "CNAME"]);

export interface ManifestFile {
  readonly sha256: string;
  readonly size: number;
}

export interface ManifestNote {
  readonly version: string;
  readonly date?: string;
  readonly en: string;
  readonly ko: string;
}

export interface ReleaseManifestV2 {
  readonly schema: 2;
  readonly app: "postapad";
  readonly version: string;
  readonly commit: string;
  readonly built: string;
  readonly size: number;
  readonly minShell: number;
  readonly shellApi: number;
  readonly cspSha256: string;
  /** Null-prototype record: look entries up with `Object.hasOwn`/`fileEntry`. */
  readonly files: Readonly<Record<string, ManifestFile>>;
  readonly notes: readonly ManifestNote[];
}

export type ParsedManifest =
  | { readonly ok: true; readonly manifest: ReleaseManifestV2; readonly id: string }
  | { readonly ok: false; readonly rule: string };

const HEX64 = /^[0-9a-f]{64}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** `<version>+<12 lowercase hex>`: a release id (layer directory name, `state.json` entries, IPC arguments). */
export const RELEASE_ID_RE = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\+[0-9a-f]{12}$/;
// eslint-disable-next-line no-control-regex -- rejecting control characters is the point
const BAD_SEGMENT_CHARS = /[\\/:%\u0000-\u001f\u007f]/;
const KNOWN: ReadonlySet<string> = new Set(KNOWN_EXTENSIONS);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** `<version>+<commit[0..12]>`: the name of a layer in the store and in `state.json`. */
export function releaseId(version: string, commit: string): string {
  return `${version}+${commit.slice(0, 12)}`;
}

/** True for a well-formed release id (safe to use as a directory name). */
export function isReleaseId(value: unknown): value is string {
  return typeof value === "string" && RELEASE_ID_RE.test(value);
}

/** True for 64 lowercase hex characters (safe to use as a blob file name). */
export function isSha256(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

/** A plain release version: semver without pre-release or build metadata, in canonical form. */
export function isReleaseVersion(value: unknown): value is string {
  const v = parseSemver(value);
  return v !== null && v.pre.length === 0 && formatSemver(v) === value;
}

/** Same segment rules as the app:// router: no `.`/`..`, `\`, `:`, `%`, control characters or empty segment. */
export function isSafePath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_PATH) return false;
  return path
    .split("/")
    .every((seg) => seg !== "" && seg !== "." && seg !== ".." && !BAD_SEGMENT_CHARS.test(seg));
}

function extensionOf(path: string): string {
  const last = path.slice(path.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  return dot < 0 ? "" : last.slice(dot + 1).toLowerCase();
}

export function fileEntry(m: ReleaseManifestV2, path: string): ManifestFile | undefined {
  return Object.hasOwn(m.files, path) ? m.files[path] : undefined;
}

/** Paths of the release the shell downloads and serves (every listed file except `NEVER_SERVED`), sorted. */
export function servedPaths(m: ReleaseManifestV2): string[] {
  return Object.keys(m.files)
    .filter((p) => !NEVER_SERVED.has(p))
    .sort();
}

/** The first served path whose extension the shell cannot serve with a known MIME type; null when all are known. */
export function unservableExtension(m: ReleaseManifestV2): string | null {
  return servedPaths(m).find((p) => !KNOWN.has(extensionOf(p))) ?? null;
}

/** Unique blobs of the served files: sha256 → size. */
export function uniqueBlobs(m: ReleaseManifestV2): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of servedPaths(m)) {
    const f = fileEntry(m, p);
    if (f) out.set(f.sha256, f.size);
  }
  return out;
}

function parseNotes(raw: unknown): ManifestNote[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_NOTES) return null;
  const notes: ManifestNote[] = [];
  for (const n of raw as unknown[]) {
    if (!isObject(n)) return null;
    const { version, date, en, ko } = n;
    if (typeof version !== "string" || version.length > 64) return null;
    if (date !== undefined && (typeof date !== "string" || date.length > 64)) return null;
    if (typeof en !== "string" || en.length > MAX_NOTE_CHARS) return null;
    if (typeof ko !== "string" || ko.length > MAX_NOTE_CHARS) return null;
    notes.push(date === undefined ? { version, en, ko } : { version, date, en, ko });
  }
  return notes;
}

/** Validates the exact signed bytes. Fail closed: the first broken rule is returned and nothing else is used. */
export function parseManifest(bytes: Uint8Array): ParsedManifest {
  const bad = (rule: string): ParsedManifest => ({ ok: false, rule });
  if (bytes.byteLength > MAX_MANIFEST_BYTES) return bad("too-large");
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return bad("json");
  }
  if (!isObject(raw)) return bad("json");
  if (raw.schema !== 2) return bad("schema");
  if (raw.app !== "postapad") return bad("app");
  const { version, commit, built, size, minShell, shellApi, cspSha256, files } = raw;
  if (!isReleaseVersion(version)) return bad("version");
  if (typeof commit !== "string" || !COMMIT.test(commit)) return bad("commit");
  if (typeof built !== "string" || !ISO.test(built) || Number.isNaN(Date.parse(built)))
    return bad("built");
  if (!isInt(size, 0, Number.MAX_SAFE_INTEGER)) return bad("size");
  if (!isInt(minShell, 1, MAX_SHELL_API)) return bad("min-shell");
  if (!isInt(shellApi, 1, MAX_SHELL_API)) return bad("shell-api");
  if (!isSha256(cspSha256)) return bad("csp-sha256");
  if (!isObject(files)) return bad("files");
  const paths = Object.keys(files);
  if (paths.length < 1 || paths.length > MAX_FILES) return bad("file-count");
  const out: Record<string, ManifestFile> = Object.create(null) as Record<string, ManifestFile>;
  let total = 0;
  for (const path of paths) {
    if (!isSafePath(path) || path === "release.json" || path === "release.json.sig")
      return bad("path");
    const f = files[path];
    if (!isObject(f)) return bad("file");
    if (!isSha256(f.sha256)) return bad("file-sha256");
    if (!isInt(f.size, 0, MAX_FILE_BYTES)) return bad("file-size");
    total += f.size;
    out[path] = { sha256: f.sha256, size: f.size };
  }
  if (total > MAX_TOTAL_BYTES) return bad("total-size");
  if (!Object.hasOwn(out, "index.html")) return bad("no-index");
  const notes = parseNotes(raw.notes);
  if (!notes) return bad("notes");
  const manifest: ReleaseManifestV2 = {
    schema: 2,
    app: "postapad",
    version,
    commit,
    built,
    size,
    minShell,
    shellApi,
    cspSha256,
    files: out,
    notes,
  };
  return { ok: true, manifest, id: releaseId(version, commit) };
}

/** Semver order of two releases (negative when a is older). Unparsable versions sort lowest. */
export function compareRelease(a: { version: string }, b: { version: string }): number {
  const x = parseSemver(a.version);
  const y = parseSemver(b.version);
  if (!x || !y) return x ? 1 : y ? -1 : 0;
  return compareSemver(x, y);
}
