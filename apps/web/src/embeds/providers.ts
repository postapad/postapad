// Video embed allowlist: which note links may show a click-to-load player, and the exact player URL for each.
// Pure (no DOM): only URL parsing. The player origins are the CSP's frame-src exception (csp.ts); a test keeps
// them equal.
import { EMBED_FRAME_ORIGINS } from "../../csp";

export type EmbedProvider = "youtube" | "vimeo";

export interface Embed {
  readonly provider: EmbedProvider;
  /** Player URL for the iframe, always on one of EMBED_FRAME_ORIGINS. */
  readonly src: string;
}

const [YOUTUBE_PLAYER, VIMEO_PLAYER] = EMBED_FRAME_ORIGINS;

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);
const VIMEO_HOSTS = new Set(["vimeo.com", "www.vimeo.com", "player.vimeo.com"]);
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;
const VIMEO_ID = /^\d{1,12}$/;
const VIMEO_HASH = /^[0-9a-f]{6,20}$/i;

/** `90`, `90s`, `1m30s`, `1h2m3s` -> seconds; anything else -> null. */
export function parseStart(v: string | null): number | null {
  if (!v) return null;
  if (/^\d{1,6}$/.test(v)) return Number(v);
  const m = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s)?$/.exec(v);
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

function youtubeId(u: URL): string | null {
  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split("/").filter(Boolean);
  if (host === "youtu.be") return parts.length === 1 ? parts[0]! : null;
  if (!YOUTUBE_HOSTS.has(host)) return null;
  if (u.pathname === "/watch") return u.searchParams.get("v");
  if (parts.length === 2 && (parts[0] === "embed" || parts[0] === "shorts" || parts[0] === "live"))
    return parts[1]!;
  return null;
}

function youtube(u: URL): Embed | null {
  const id = youtubeId(u);
  if (id === null || !YOUTUBE_ID.test(id)) return null;
  const start = parseStart(u.searchParams.get("t") ?? u.searchParams.get("start"));
  const query = start ? `?start=${start}` : "";
  return { provider: "youtube", src: `${YOUTUBE_PLAYER}/embed/${id}${query}` };
}

function vimeo(u: URL): Embed | null {
  const host = u.hostname.toLowerCase();
  if (!VIMEO_HOSTS.has(host)) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  let id: string | undefined;
  let hash: string | null = u.searchParams.get("h");
  if (host === "player.vimeo.com") {
    if (parts.length !== 2 || parts[0] !== "video") return null;
    id = parts[1];
  } else if (parts.length === 1 || parts.length === 2) {
    id = parts[0];
    if (parts.length === 2) hash = parts[1]!; // unlisted video: vimeo.com/<id>/<hash>
  } else return null;
  if (id === undefined || !VIMEO_ID.test(id)) return null;
  if (hash !== null && !VIMEO_HASH.test(hash)) return null;
  const query = new URLSearchParams();
  if (hash !== null) query.set("h", hash.toLowerCase());
  query.set("dnt", "1");
  return { provider: "vimeo", src: `${VIMEO_PLAYER}/video/${id}?${query.toString()}` };
}

/** The player for a note link, or null when the link is not an allowlisted video page. */
export function embedFor(url: string): Embed | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  // The player is always https; the link may be either scheme. Odd forms (credentials, a port) are not videos.
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username !== "" || u.password !== "" || u.port !== "") return null;
  return youtube(u) ?? vimeo(u);
}

/** Visible name of a provider (a brand name: not translated). */
export const providerName = (p: EmbedProvider): string => (p === "youtube" ? "YouTube" : "Vimeo");
