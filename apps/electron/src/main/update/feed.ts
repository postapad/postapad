// Fallback source for the update check: the public releases.atom feed of the repository, used only while the GitHub
// API answers with a rate limit. Pure and strict: the XML is untrusted input and is never parsed by an XML engine or
// rendered; only `<entry>` blocks are scanned for one link of the exact Release page shape, whose tag is validated.
// Nothing from the feed is used as a URL (the Release page address is rebuilt from the validated tag).
import { MAX_RELEASES, releasePageUrl, type ReleaseInfo } from "./release";
import { formatSemver, parseReleaseTag } from "./version";

export const ATOM_FEED_URL = "https://github.com/postapad/postapad/releases.atom";
const TAG_LINK =
  /^https:\/\/github\.com\/postapad\/postapad\/releases\/tag\/([^/?#"'<>\s]{1,100})$/;
const MAX_ENTRY_BYTES = 200_000;

export type ParsedFeed =
  | { readonly ok: true; readonly releases: readonly ReleaseInfo[] }
  | { readonly ok: false; readonly rule: string };

/** Whether `url` is exactly the releases feed (https, no credentials, no port, no query). */
export function isAtomFeedUrl(url: string): boolean {
  return url === ATOM_FEED_URL;
}

/**
 * Release candidates in a releases.atom document. Fails closed on a document that is not an Atom feed; entries
 * without the expected link, with a tag that is not `v<semver>`, or with a pre-release version are skipped. The feed
 * lists published releases only (no drafts); it does not mark pre-releases, so only a pre-release version in the tag
 * is excluded. Notes are not in the feed in a safe form (escaped HTML), so they are empty.
 */
export function parseAtomFeed(xml: string): ParsedFeed {
  if (!/<feed[\s>]/.test(xml.slice(0, 2000))) return { ok: false, rule: "not-atom" };
  const releases: ReleaseInfo[] = [];
  let seen = 0;
  let from = 0;
  for (;;) {
    const start = xml.indexOf("<entry>", from);
    if (start < 0) break;
    const end = xml.indexOf("</entry>", start);
    if (end < 0) return { ok: false, rule: "unclosed-entry" };
    from = end + 8;
    if (++seen > MAX_RELEASES) return { ok: false, rule: "too-many" };
    const entry = xml.slice(start, end);
    if (entry.length > MAX_ENTRY_BYTES) return { ok: false, rule: "entry-size" };
    const link = /<link\b[^>]*\bhref="([^"]*)"[^>]*>/.exec(entry);
    const m = link ? TAG_LINK.exec(link[1]!) : null;
    if (!m) continue;
    let tag: string;
    try {
      tag = decodeURIComponent(m[1]!);
    } catch {
      continue;
    }
    const semver = parseReleaseTag(tag);
    if (!semver || semver.pre.length > 0) continue;
    // The feed also lists bare tags (release-shell pushes the tag before the draft is published). Only a Release
    // has the title release-shell sets, `Postapad <version>`.
    const title = /<title>([^<]*)<\/title>/.exec(entry);
    if (!title || title[1] !== `Postapad ${formatSemver(semver)}`) continue;
    releases.push({
      version: formatSemver(semver),
      semver,
      tag,
      name: "",
      notes: "",
      pageUrl: releasePageUrl(tag),
    });
  }
  return { ok: true, releases };
}
