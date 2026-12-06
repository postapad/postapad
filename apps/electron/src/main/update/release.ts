// Schema check of the GitHub Releases list (`GET /repos/<owner>/<repo>/releases`) and the choice of the release to
// offer. Pure: the JSON is untrusted input, so every field used is type-checked and size-capped; nothing from it is
// ever used as a URL (the Release page address is built from the validated tag).
import { compareSemver, formatSemver, parseReleaseTag, parseSemver, type SemVer } from "./version";

export const RELEASES_PAGE = "https://github.com/postapad/postapad/releases";
/** Most entries accepted in one response (the request asks for fewer). */
export const MAX_RELEASES = 100;
/** Release notes longer than this are cut (they are shown as plain text). */
export const MAX_NOTES = 20_000;
const MAX_TAG = 100;
const MAX_NAME = 200;

export interface ReleaseInfo {
  readonly version: string;
  readonly semver: SemVer;
  readonly tag: string;
  readonly name: string;
  readonly notes: string;
  /** The Release page on github.com, where the installer is downloaded. */
  readonly pageUrl: string;
}

export type ParsedReleases =
  | { readonly ok: true; readonly releases: readonly ReleaseInfo[] }
  | { readonly ok: false; readonly rule: string };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const optString = (v: unknown): v is string | null | undefined =>
  v === undefined || v === null || typeof v === "string";

export function releasePageUrl(tag: string): string {
  return `${RELEASES_PAGE}/tag/${encodeURIComponent(tag)}`;
}

/**
 * Validates the whole list (fail closed: one malformed entry rejects the response). Drafts, pre-releases and
 * tags that are not `v<semver>` (other release lines) are skipped, not errors.
 */
export function parseReleaseList(raw: unknown): ParsedReleases {
  if (!Array.isArray(raw)) return { ok: false, rule: "not-a-list" };
  if (raw.length > MAX_RELEASES) return { ok: false, rule: "too-many" };
  const releases: ReleaseInfo[] = [];
  for (const entry of raw as unknown[]) {
    if (!isObject(entry)) return { ok: false, rule: "entry" };
    const { tag_name: tag, draft, prerelease, body, name } = entry;
    if (typeof tag !== "string" || tag.length === 0 || tag.length > MAX_TAG)
      return { ok: false, rule: "tag" };
    if (typeof draft !== "boolean" || typeof prerelease !== "boolean")
      return { ok: false, rule: "flags" };
    if (!optString(body) || !optString(name)) return { ok: false, rule: "text" };
    if (draft || prerelease) continue;
    const semver = parseReleaseTag(tag);
    if (!semver || semver.pre.length > 0) continue;
    releases.push({
      version: formatSemver(semver),
      semver,
      tag,
      name: (name ?? "").slice(0, MAX_NAME),
      notes: (body ?? "").slice(0, MAX_NOTES),
      pageUrl: releasePageUrl(tag),
    });
  }
  return { ok: true, releases };
}

/** The newest release strictly newer than `current`; null when there is none (never a downgrade). */
export function pickUpdate(releases: readonly ReleaseInfo[], current: string): ReleaseInfo | null {
  const cur = parseSemver(current);
  if (!cur) return null;
  let best: ReleaseInfo | null = null;
  for (const r of releases) {
    if (compareSemver(r.semver, cur) <= 0) continue;
    if (!best || compareSemver(r.semver, best.semver) > 0) best = r;
  }
  return best;
}
