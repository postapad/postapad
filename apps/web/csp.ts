// Single source of truth for the Content-Security-Policy (no external network by default).
// Used by the Vite plugin below as a <meta> tag (static hosts) and reusable
// later as an Electron response header (see cspHeader()).
// Every exception must carry a reason comment. Current exceptions: frame-src (opt-in video embeds), connect-src
// (opt-in AI endpoints, the opt-in AI web search server and the opt-in git backup), and script-src / worker-src
// (the sandboxed plugin frames; no network), below.

/**
 * Origins of the opt-in video embeds (Settings > Links and embeds, off by default). Players load in sandboxed
 * iframes only after a click on each embed. src/embeds/providers.ts builds iframe URLs on exactly these origins.
 */
export const EMBED_FRAME_ORIGINS = [
  "https://www.youtube-nocookie.com", // YouTube's privacy-enhanced player (no cookies until playback)
  "https://player.vimeo.com", // Vimeo player (requested with dnt=1)
] as const;

/**
 * connect-src sources for opt-in AI endpoints: any https host, and loopback http for local servers (Ollama,
 * LM Studio). Only the names localhost and 127.0.0.1 are listed: browsers reject a wildcard port on an IPv6 literal,
 * so ::1 cannot be admitted, and checkEndpoint refuses the other loopback spellings on the web. Never plain http to
 * other hosts. Narrowed at startup by the connect lock.
 */
export const AI_CONNECT_SOURCES = ["https:", "http://localhost:*", "http://127.0.0.1:*"] as const;

/**
 * connect-src sources for the relay WebSocket (sharing, device pairing). Relay addresses are user configuration
 * (Settings > Sharing > Relays), so a static host cannot list them: any wss: host, plus loopback ws: for a local
 * development relay. `https:` does not cover `wss:` in the CSP3 scheme-matching rules, so wss: is listed itself.
 * Narrowed at startup by the connect lock to the enabled relays' origins (src/net/connect-lock.ts).
 */
export const RELAY_CONNECT_SOURCES = ["wss:", "ws://localhost:*", "ws://127.0.0.1:*"] as const;

/**
 * SHA-256 of apps/web/plugin-host/boot.js, the only inline script anywhere: the boot script of the plugin host document.
 * test/csp-allowlist.test.ts hashes the file and fails (printing the new value) when this is stale.
 */
export const PLUGIN_BOOT_HASH = "'sha256-uNQlbhLA19aBUWwo8Juo+yHnaWmjiw+QFsb4PVhTA1E='";

export const CSP_DIRECTIVES: Record<string, string[]> = {
  // Everything not listed falls back to own origin only; no external origins.
  "default-src": ["'self'"],
  // No 'unsafe-inline' / 'unsafe-eval': Vite emits external module scripts.
  // Reason: 'wasm-unsafe-eval' lets WebAssembly compile (and nothing else: it does not allow eval or inline script).
  // The QR scanner (zxing-wasm, loaded only when the browser has no BarcodeDetector) runs a wasm file served from our own origin.
  // Reason for PLUGIN_BOOT_HASH and blob:: sandboxed plugins (docs/PLUGINS.md section 7). A plugin frame is an
  // `<iframe sandbox="allow-scripts" srcdoc>` with an opaque origin; a srcdoc document inherits this policy and adds its
  // own (PLUGIN_HOST_DIRECTIVES), and it must enforce both, so this one has to admit what the frame runs: its inline
  // boot script (by hash, nothing else inline) and the plugin bundle the boot imports from a blob: URL. The frame has
  // `connect-src 'none'`, so neither adds a network path. blob: URLs are made only by script, so an HTML injection
  // cannot use it. This cannot be narrower while plugin frames are srcdoc documents; test/blob-script-sinks.test.ts lists
  // the files that make object URLs and checks that none turns one into a script, worker or import. A srcdoc document (unlike a page fetched from the app origin) works offline without the service
  // worker, which Chromium does not consult for a sandboxed frame. In safe mode the app adds CSP_PLUGINS_OFF.
  "script-src": ["'self'", "'wasm-unsafe-eval'", PLUGIN_BOOT_HASH, "blob:"],
  // No 'unsafe-inline': styles ship as external CSS; dynamic colors use classes/data-attributes.
  "style-src": ["'self'"],
  // data: for tiny inline images (icons); blob: for locally created object URLs. No remote images.
  "img-src": ["'self'", "data:", "blob:"],
  // Bundled fonts only (no external font CDN).
  "font-src": ["'self'"],
  // Reason: the sharing relay WebSocket (RELAY_CONNECT_SOURCES above; user-configured relays, narrowed by the connect lock)
  // and opt-in AI endpoints (Settings > AI, off by default) and the opt-in git backup (Settings > Git backup,
  // https://api.github.com, which https: covers) and the opt-in AI web search server (Settings > AI > Web search, off by
  // default: a SearXNG address the user sets, which the same https: and loopback-http sources cover; no new source is
  // added, and no request is made unless the user turns search on for a message). The user picks any OpenAI-compatible or local server, which a static
  // host cannot list ahead of time, so https: and loopback http are allowed here. The app adds a second policy at
  // startup (src/net/connect-lock.ts) that narrows this to 'self' plus the origins of the providers (and the web search
  // server) configured at that moment (and the GitHub API origin on the web, only while a git repository is connected); policies only ever
  // tighten, so with both off nothing external can load. The relay sources (RELAY_CONNECT_SOURCES) are narrowed by the same
  // lock to the enabled relays; the desktop page holds the relay connection itself. Plugins with the `net` permission use the same sources: the
  // origins the user granted to enabled plugins join the connect lock at startup (src/plugins/net-origins.ts). The
  // desktop header uses this list too, because the desktop page makes the plugins' brokered requests itself; there the
  // lock admits only the plugin origins and the enabled relays (AI and GitHub requests go through main), and main's request filter lets
  // through only the origins the main window declared for its plugins at load (apps/electron/src/main/plugins.ts).
  "connect-src": ["'self'", ...AI_CONNECT_SOURCES, ...RELAY_CONNECT_SOURCES],
  // Reason: the offline service worker (/sw.js) is registered from the app origin. blob: for the classic workers a
  // plugin may start inside its sandboxed frame (inherited by the srcdoc document, see script-src); no network.
  "worker-src": ["'self'", "blob:"],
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

// Directives the Electron header would change. None: connect-src keeps the plugin network sources and the relay
// WebSocket sources (see its reason; the page itself holds the sharing connection, whose end-to-end keys never leave
// the renderer); the desktop page never calls GitHub or an AI provider itself (main does), which the connect lock and
// main's request filter enforce.
export const CSP_HEADER_OVERRIDES: Record<string, string[]> = {};

/**
 * Extra policy the app adds as a second <meta> at startup while embeds are off (src/embeds/frame-lock.ts).
 * Every policy must allow a load, so this blocks every frame however the main policy reads. A page cannot
 * remove a policy: turning embeds on takes effect after a reload.
 */
export const CSP_FRAMES_OFF = "frame-src 'none'";

/**
 * Extra policy added at startup in safe mode (src/embeds/frame-lock.ts): takes the plugin sources out of script-src
 * and worker-src again, so no plugin frame can run its boot script even if app code created one. It keeps
 * 'wasm-unsafe-eval', so the QR scanner and the device crypto still compile their own-origin WebAssembly in safe mode.
 */
export const CSP_PLUGINS_OFF = "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'";

/**
 * Added while plugin frames run and video embeds are on (with embeds off, CSP_FRAMES_OFF already blocks every URL):
 * drops 'self' from frame-src, so a plugin that navigates its own frame cannot load an app page into it.
 */
export const CSP_FRAMES_PLUGINS = `frame-src ${EMBED_FRAME_ORIGINS.join(" ")}`;

/**
 * Policy of the plugin host document (the srcdoc of every plugin frame), on top of the app policy it inherits.
 * The effective policy is the intersection of both. No styles or fonts by URL: the inherited style-src 'self' and
 * font-src 'self' would refuse blob: anyway, and the frame's own 'self' is opaque. Plugins style through CSSOM and
 * constructable style sheets and load fonts with `new FontFace(name, bytes)`, which CSP does not govern.
 */
export const PLUGIN_HOST_DIRECTIVES: Record<string, string[]> = {
  "default-src": ["'none'"],
  // The boot script (by hash) and the plugin's single-file ES module bundle (blob: URL made in the frame).
  "script-src": [PLUGIN_BOOT_HASH, "blob:"],
  // Images the plugin makes from bytes it holds; nothing by URL from any origin, the app's included.
  "img-src": ["data:", "blob:"],
  // Classic blob: workers only (Chromium refuses module workers in an opaque origin).
  "worker-src": ["blob:"],
  // No network at all: requests go through the host's broker (net.fetch), which the app policy also checks.
  "connect-src": ["'none'"],
  "frame-src": ["'none'"],
  "form-action": ["'none'"],
  "base-uri": ["'none'"],
  "object-src": ["'none'"],
  // WebRTC (STUN/TURN and the DNS lookups for ICE servers) is not governed by connect-src, so a plugin that could read
  // notes could send them out that way. There is no `webrtc` directive here on purpose: Chromium logs it as
  // unrecognized. The boot script removes the WebRTC globals and child frames instead (best effort, docs/SECURITY.md).
  // frame-src 'none' does not stop a child frame: it governs fetches, not the initial about:blank or a srcdoc document.
  // DOM XSS sinks (innerHTML and friends) need Trusted Types, enforced by Chromium and WebKit alike. There is no
  // `trusted-types` directive: 'none' would take createScriptURL (needed for a worker) from plugins, and a list of
  // policy names would not limit what a policy returns. The boot script checks every policy's createHTML instead, so
  // no markup that makes a frame reaches a parser.
  "require-trusted-types-for": ["'script'"],
};

/** Policy string for the plugin host document's <meta> tag. */
export function pluginHostCsp(): string {
  return serialize(PLUGIN_HOST_DIRECTIVES);
}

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
  return serialize({ ...CSP_DIRECTIVES, ...CSP_HEADER_ONLY, ...CSP_HEADER_OVERRIDES });
}
