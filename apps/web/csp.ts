// Single source of truth for the Content-Security-Policy (no external network by default).
// Used by the Vite plugin below as a <meta> tag (static hosts) and reusable
// later as an Electron response header (see cspHeader()).
// Every exception must carry a reason comment. Current exceptions: frame-src (opt-in video embeds, below).

/**
 * Origins of the opt-in video embeds (Settings > Links and embeds, off by default). Players load in sandboxed
 * iframes only after a click on each embed. src/embeds/providers.ts builds iframe URLs on exactly these origins.
 */
export const EMBED_FRAME_ORIGINS = [
  "https://www.youtube-nocookie.com", // YouTube's privacy-enhanced player (no cookies until playback)
  "https://player.vimeo.com", // Vimeo player (requested with dnt=1)
] as const;

export const CSP_DIRECTIVES: Record<string, string[]> = {
  // Everything not listed falls back to own origin only; no external origins.
  "default-src": ["'self'"],
  // No 'unsafe-inline' / 'unsafe-eval': Vite emits external module scripts.
  "script-src": ["'self'"],
  // No 'unsafe-inline': styles ship as external CSS; dynamic colors use classes/data-attributes.
  "style-src": ["'self'"],
  // data: for tiny inline images (icons); blob: for locally created object URLs. No remote images.
  "img-src": ["'self'", "data:", "blob:"],
  // Bundled fonts only (no external font CDN).
  "font-src": ["'self'"],
  // Network starts at own origin only; opt-in features (embeds, AI, relay) add a commented line each.
  "connect-src": ["'self'"],
  // Reason: the offline service worker (/sw.js) is registered from the app origin. Same-origin only.
  "worker-src": ["'self'"],
  // Reason: opt-in video embeds (off by default). While the setting is off, the app adds a second policy,
  // CSP_FRAMES_OFF below, at startup; policies only ever tighten, so no frame can load at all.
  "frame-src": ["'self'", ...EMBED_FRAME_ORIGINS],
  // Reason: the web app manifest (/manifest.webmanifest) is served from the app origin.
  "manifest-src": ["'self'"],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
  "form-action": ["'self'"],
};

// Directives that browsers ignore in a <meta> tag; only valid as an HTTP header (Electron).
export const CSP_HEADER_ONLY: Record<string, string[]> = {
  "frame-ancestors": ["'none'"],
};

/**
 * Extra policy the app adds as a second <meta> at startup while embeds are off (src/embeds/frame-lock.ts).
 * Every policy must allow a load, so this blocks every frame however the main policy reads. A page cannot
 * remove a policy: turning embeds on takes effect after a reload.
 */
export const CSP_FRAMES_OFF = "frame-src 'none'";

function serialize(d: Record<string, string[]>): string {
  return Object.entries(d)
    .map(([k, v]) => `${k} ${v.join(" ")}`)
    .join("; ");
}

/** Policy string for the <meta http-equiv> tag. */
export function cspMeta(): string {
  return serialize(CSP_DIRECTIVES);
}

/** Policy string for an HTTP response header (Electron app:// handler). */
export function cspHeader(): string {
  return serialize({ ...CSP_DIRECTIVES, ...CSP_HEADER_ONLY });
}
