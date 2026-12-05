// The web links of a note body as preview items: the URL, its site (host) and the title the user wrote as the
// link text. Pure (no DOM, no network): nothing is fetched for a preview, the note text is all there is.
import { findLinks, unescapeMarkdown, type UrlLink } from "@postapad/core";
import { embedFor, type Embed } from "./providers";

export interface LinkItem {
  /** The URL that opens (outside the app window). */
  readonly url: string;
  /** Host name shown on the card (lower case, `www.` kept as written). */
  readonly host: string;
  /** The link text the user wrote (`[title](url)`), or null for a bare URL or autolink. */
  readonly title: string | null;
  /** The click-to-load player when the URL is an allowlisted video page. */
  readonly embed: Embed | null;
}

/** At most this many items per note: the strip is a summary, not a second editor. */
export const MAX_LINK_ITEMS = 50;

/** The text between the brackets of `[text](url)`, unescaped, whitespace collapsed; null when empty. */
export function inlineLinkText(body: string, link: UrlLink): string | null {
  if (link.kind !== "inline" || body[link.from] !== "[") return null;
  let depth = 0;
  for (let i = link.from; i < link.to; i++) {
    const c = body[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]" && --depth === 0) {
      const text = unescapeMarkdown(body.slice(link.from + 1, i))
        .replace(/\s+/g, " ")
        .trim();
      return text === "" ? null : text;
    }
  }
  return null;
}

function hostOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.hostname : null;
  } catch {
    return null;
  }
}

/** Web links (http/https, not images) of a note body in body order, one item per URL. */
export function linkItems(body: string): LinkItem[] {
  const out: LinkItem[] = [];
  const seen = new Map<string, number>();
  for (const link of findLinks(body).urls) {
    if (link.image || !link.openable) continue;
    const host = hostOf(link.url);
    if (host === null || host === "") continue;
    const title = inlineLinkText(body, link);
    const at = seen.get(link.url);
    if (at !== undefined) {
      // A later occurrence may carry the title an earlier bare URL lacked.
      if (out[at]!.title === null && title !== null) out[at] = { ...out[at]!, title };
      continue;
    }
    if (out.length >= MAX_LINK_ITEMS) break;
    seen.set(link.url, out.length);
    out.push({ url: link.url, host, title, embed: embedFor(link.url) });
  }
  return out;
}
