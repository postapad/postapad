import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CSP_DIRECTIVES,
  framesOffPolicy,
  framesPluginsPolicy,
  CSP_HEADER_ONLY,
  CSP_HEADER_OVERRIDES,
  CSP_PLUGINS_OFF,
  cspHeader,
  cspMeta,
  EMBED_FRAME_ORIGINS,
  PLUGIN_BOOT_HASH,
  PLUGIN_HOST_DIRECTIVES,
  pluginHostCsp,
  NET_FRAME_DIRECTIVES,
  NET_FRAME_FILE,
  NET_FRAME_PATH,
  netFrameCspHeader,
  netFrameCspMeta,
  netFrameLockPolicy,
  netFramePage,
  shellCspDigestInput,
} from "../csp";
import { cspMetaDemo } from "../csp-demo";
import { PLUGIN_BOOT_SCRIPT, PLUGIN_HOST_DOCUMENT } from "../src/plugins/sandbox/host-document";

// The policy is checked in as an explicit allowlist. Widening the CSP (a new directive, a new source, an
// unsafe keyword) fails this test until the entry below is added together with the reason for it.
// Anything not listed is `'self'` through default-src, or blocked.
interface Allowed {
  sources: string[];
  /** Why this directive is allowed to differ from `default-src 'self'` (required when it does). */
  reason?: string;
}

const ALLOWED: Record<string, Allowed> = {
  "default-src": { sources: ["'self'"] },
  "script-src": {
    sources: ["'self'", "'wasm-unsafe-eval'", PLUGIN_BOOT_HASH, "blob:"],
    reason:
      "WebAssembly compilation only (no eval, no inline script): the QR scanner (zxing-wasm, own-origin .wasm, lazy) and the pairing crypto; and sandboxed plugin frames are srcdoc documents that inherit this policy: their inline boot script (by hash, the only inline script) and the plugin bundle it imports from a blob: URL; no network source; the plugin sources are removed again in safe mode",
  },
  "style-src": { sources: ["'self'"] },
  "img-src": {
    sources: ["'self'", "data:", "blob:"],
    reason: "data: for tiny inline icons; blob: for locally created object URLs. No remote images.",
  },
  "font-src": { sources: ["'self'"] },
  "connect-src": {
    sources: [
      "'self'",
      "https:",
      "http://localhost:*",
      "http://127.0.0.1:*",
      "wss:",
      "ws://localhost:*",
      "ws://127.0.0.1:*",
    ],
    reason:
      "opt-in AI endpoints chosen by the user, the opt-in AI web search server (SearXNG, set by the user; no new source) and the opt-in git backup (GitHub API) (any https host, loopback http for local servers), and the user-configured sharing relays (any wss host, loopback ws for a local relay; https: does not match wss:); a second policy added at startup narrows it to the providers (and web search server) configured then and, while a git repository is connected, the GitHub API, so with AI and git backup off only 'self' is reachable; the origins granted to enabled plugins with the net permission join that lock the same way (on the desktop, where the header keeps these sources, main's request filter also admits only the origins the main window declared for its plugins)",
  },
  "worker-src": {
    sources: ["'self'", "blob:"],
    reason:
      "the offline service worker is served from the app origin; blob: for classic workers inside sandboxed plugin frames (inherited by their srcdoc)",
  },
  "frame-src": {
    sources: ["'self'", "https://www.youtube-nocookie.com", "https://player.vimeo.com"],
    reason:
      "opt-in video embeds (off by default; a second policy blocks every frame until the setting is on)",
  },
  "manifest-src": {
    sources: ["'self'"],
    reason: "the web app manifest is served from the app origin",
  },
  "object-src": { sources: ["'none'"] },
  "base-uri": { sources: ["'self'"] },
  "form-action": { sources: ["'self'"] },
};

const ALLOWED_HEADER_ONLY: Record<string, string[]> = {
  "frame-ancestors": ["'none'"], // ignored in a <meta> tag; only valid as the Electron response header
};

/** Sources that must never appear in any directive. */
const FORBIDDEN = [
  "'unsafe-inline'",
  "'unsafe-eval'",
  "'unsafe-hashes'",
  "*",
  "http:",
  "https:",
  "ws:",
  "wss:",
];
/** The only hash source: the plugin boot script. */
const HASHES = [PLUGIN_BOOT_HASH];
/** Bare scheme allowed only in connect-src (AI endpoints; see the reason there). */
const CONNECT_ONLY = ["https:", "wss:"];

describe("CSP allowlist", () => {
  it("matches the allowlist exactly (every difference needs a listed reason)", () => {
    const actual = Object.fromEntries(Object.entries(CSP_DIRECTIVES).map(([k, v]) => [k, [...v]]));
    const allowed = Object.fromEntries(Object.entries(ALLOWED).map(([k, v]) => [k, v.sources]));
    expect(actual).toEqual(allowed);
  });

  it("lists a reason for every directive that goes beyond own origin", () => {
    for (const [name, entry] of Object.entries(ALLOWED)) {
      const beyondSelf = entry.sources.some((s) => s !== "'self'" && s !== "'none'");
      if (beyondSelf) expect(entry.reason, name).toBeTruthy();
    }
  });

  it("keeps the header-only directives to the allowlist", () => {
    expect(CSP_HEADER_ONLY).toEqual(ALLOWED_HEADER_ONLY);
  });

  it("never allows unsafe keywords, wildcards or bare schemes (only data: and blob: for images)", () => {
    for (const [name, sources] of Object.entries({ ...CSP_DIRECTIVES, ...CSP_HEADER_ONLY })) {
      for (const s of sources) {
        if (name === "connect-src" && CONNECT_ONLY.includes(s)) continue;
        expect(FORBIDDEN, `${name} ${s}`).not.toContain(s);
      }
    }
  });

  it("allows network origins only in frame-src (https) and connect-src (loopback http and ws)", () => {
    for (const [name, sources] of Object.entries(CSP_DIRECTIVES)) {
      const origins = sources.filter((s) => /^[a-z]+:\/\//.test(s));
      if (name === "frame-src") for (const o of origins) expect(o).toMatch(/^https:\/\//);
      else if (name === "connect-src")
        for (const o of origins) expect(o).toMatch(/^(http|ws):\/\/(localhost|127\.0\.0\.1):\*$/);
      else expect(origins, name).toEqual([]);
    }
  });

  it("gives the desktop response header the meta tag's connect-src (the page makes the plugins' brokered requests and holds the relay connection; the connect lock and main's request filter narrow it)", () => {
    const connect =
      "connect-src 'self' https: http://localhost:* http://127.0.0.1:* wss: ws://localhost:* ws://127.0.0.1:*;";
    expect(cspHeader()).toContain(connect);
    expect(cspMeta()).toContain(connect);
    expect(CSP_HEADER_OVERRIDES).toEqual({});
  });

  it("serializes the checked-in policy into the meta tag and the header", () => {
    const meta = cspMeta().split("; ");
    expect(meta).toHaveLength(Object.keys(ALLOWED).length);
    expect(cspHeader()).toContain("frame-ancestors 'none'");
    expect(cspMeta()).not.toContain("frame-ancestors");
    expect(framesOffPolicy()).toBe("frame-src 'none'");
  });

  it("has no hash source but the plugin boot script", () => {
    for (const [name, sources] of Object.entries(CSP_DIRECTIVES)) {
      for (const s of sources.filter((x) => x.startsWith("'sha")))
        expect(HASHES, name).toContain(s);
    }
  });

  it("keeps the plugin sources out of the demo build", () => {
    expect(cspMetaDemo()).toContain("script-src 'self';");
    // Only img-src may name blob: (object URLs of images); no script or worker source may.
    for (const d of ["script-src", "worker-src"])
      expect(
        cspMetaDemo()
          .split("; ")
          .find((x) => x.startsWith(d)) ?? "",
        d,
      ).not.toContain("blob:");
  });

  it("takes the plugin sources out again in safe mode and keeps app pages out of plugin frames", () => {
    expect(CSP_PLUGINS_OFF).toBe("script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'");
    expect(framesPluginsPolicy()).toBe(`frame-src ${EMBED_FRAME_ORIGINS.join(" ")}`);
    expect(framesPluginsPolicy()).not.toContain("'self'");
  });
});

describe("plugin host document policy", () => {
  it("pins the boot script hash to the checked-in file", () => {
    const file = readFileSync(new URL("../plugin-host/boot.js", import.meta.url), "utf8");
    expect(file).not.toContain(String.fromCharCode(13));
    const hash = `'sha256-${createHash("sha256").update(file, "utf8").digest("base64")}'`;
    expect(PLUGIN_BOOT_HASH, "update PLUGIN_BOOT_HASH in csp.ts to this value").toBe(hash);
    expect(PLUGIN_BOOT_SCRIPT).toBe(file);
  });

  it("matches the allowlist exactly", () => {
    expect(PLUGIN_HOST_DIRECTIVES).toEqual({
      "default-src": ["'none'"],
      "script-src": [PLUGIN_BOOT_HASH, "blob:"],
      "img-src": ["data:", "blob:"],
      "worker-src": ["blob:"],
      "connect-src": ["'none'"],
      "frame-src": ["'none'"],
      "form-action": ["'none'"],
      "base-uri": ["'none'"],
      "object-src": ["'none'"],
      "require-trusted-types-for": ["'script'"],
    });
  });

  it("never allows unsafe keywords, network sources or 'self' (the frame's origin is opaque)", () => {
    const csp = pluginHostCsp();
    for (const s of [...FORBIDDEN, "'self'"]) {
      expect(csp.split(/[ ;]+/), s).not.toContain(s);
    }
    expect(csp).not.toMatch(/https?:/);
    expect(csp).not.toContain("style-src");
    // The app policy admits WebAssembly for its own code; the frame's own policy must keep plugins from compiling any.
    expect(csp).not.toContain("wasm-unsafe-eval");
  });

  it("leaves WebRTC to the boot script, which removes it and child frames in the plugin frame", () => {
    // No `webrtc` directive: Chromium reports it as unrecognized, and the boot script does the blocking.
    expect(pluginHostCsp()).not.toContain("webrtc");
    expect(cspMeta()).not.toContain("webrtc");
    expect(cspHeader()).not.toContain("webrtc");
    // frame-src 'none' does not stop an about:blank or srcdoc child, so every way to make a frame is guarded there.
    for (const needle of [
      "RTCPeerConnection",
      "webkitRTCPeerConnection",
      "RTCDataChannel",
      '"createElement"',
      '"createElementNS"',
      '"createDocument"',
      '"createPolicy"',
      '"execCommand"',
      "XSLTProcessor",
      '"attachShadow"',
      "clonable: false",
      "CustomElementRegistry",
      '"setHTMLUnsafe"',
      '"parseHTMLUnsafe"',
      '"setHTML"',
      '"parseHTML"',
      "MutationObserver",
    ])
      expect(PLUGIN_BOOT_SCRIPT, needle).toContain(needle);
  });

  it("keeps Trusted Types policies available to plugins and checks their markup in the boot script", () => {
    // No `trusted-types` directive: 'none' would take createScriptURL (workers) away from plugins.
    expect(
      pluginHostCsp()
        .split("; ")
        .filter((d) => d.startsWith("trusted-types")),
    ).toEqual([]);
    const literal = (name: string): RegExp => {
      const m = new RegExp(`const ${name} = /(.+)/([a-z]*);`).exec(PLUGIN_BOOT_SCRIPT);
      expect(m, name).not.toBeNull();
      return new RegExp(m![1]!, m![2]);
    };
    const tag = literal("frameTag");
    for (const t of ["iframe", "IFRAME", "frame", "object", "embed", "x:iframe", "html:Embed"])
      expect(tag.test(t), t).toBe(true);
    for (const t of ["div", "iframes", "frameset", "objects", "embedded", "canvas"])
      expect(tag.test(t), t).toBe(false);
    const markup = literal("frameMarkup");
    for (const m of [
      "<div><iframe></iframe></div>",
      "<DIV><IFRAME SRCDOC=x>",
      "<p><frame/>",
      "<object data=x>",
      "<embed	src=x>",
      "<svg><foreignObject><iframe>",
      "<x:iframe xmlns:x='http://www.w3.org/1999/xhtml'/>",
      '<!DOCTYPE r [<!ENTITY e "<i&#102;rame/>">]><r>&e;</r>',
      "<template><iframe",
      '<div><template shadowrootmode="open"></template></div>',
      "<TEMPLATE SHADOWROOTMODE=closed>",
      "<template shadowroot=open>",
    ])
      expect(markup.test(m), m).toBe(true);
    for (const m of [
      "<b>fine</b>",
      "a timeframe of 3 days",
      "&lt;iframe&gt;",
      "<iframes>",
      "<frameset>",
      "<embedded-view>",
    ])
      expect(markup.test(m), m).toBe(false);
  });

  it("puts the policy before the one inline script in the srcdoc document", () => {
    const doc = PLUGIN_HOST_DOCUMENT;
    expect(doc.indexOf(`content="${pluginHostCsp()}"`)).toBeGreaterThan(0);
    expect(doc.indexOf("<script>")).toBeGreaterThan(doc.indexOf(pluginHostCsp()));
    expect(doc.split("<script").length).toBe(2);
    expect(doc).toContain(`<script>${PLUGIN_BOOT_SCRIPT}</script>`);
    expect(pluginHostCsp()).not.toContain('"');
  });
});

describe("net frame policy", () => {
  it("runs no script and has no 'self' in connect-src", () => {
    expect(NET_FRAME_DIRECTIVES["script-src"]).toEqual(["'none'"]);
    expect(NET_FRAME_DIRECTIVES["default-src"]).toEqual(["'none'"]);
    for (const s of NET_FRAME_DIRECTIVES["connect-src"]!) expect(s).not.toBe("'self'");
    expect(netFrameCspMeta()).toContain("connect-src https: wss: http://localhost:*");
    for (const d of ["frame-src", "object-src", "base-uri", "form-action"])
      expect(NET_FRAME_DIRECTIVES[d], d).toEqual(["'none'"]);
  });

  it("adds frame-ancestors only to the header, and the page carries the meta policy", () => {
    expect(netFrameCspMeta()).not.toContain("frame-ancestors");
    expect(netFrameCspHeader()).toBe(`${netFrameCspMeta()}; frame-ancestors 'self'`);
    const page = netFramePage();
    expect(page).toContain(`content="${netFrameCspMeta()}"`);
    expect(page).toContain('data-postapad="net-frame"');
    expect(page).not.toContain("<script");
    expect(NET_FRAME_PATH).toBe(`/${NET_FRAME_FILE}`);
  });

  it("locks the frame to the exact origins and refuses an empty list", () => {
    expect(netFrameLockPolicy(["https://a.example", "wss://a.example"])).toBe(
      "connect-src https://a.example wss://a.example",
    );
    expect(() => netFrameLockPolicy([])).toThrow();
  });

  it("admits the net frame URL in the frame locks only when given", () => {
    const url = "https://app.example/plugin-net.html";
    expect(framesOffPolicy(null)).toBe("frame-src 'none'");
    expect(framesOffPolicy(url)).toBe(`frame-src ${url}`);
    expect(framesPluginsPolicy(url)).toBe(`frame-src ${EMBED_FRAME_ORIGINS.join(" ")} ${url}`);
    expect(framesPluginsPolicy(url)).not.toContain("'self'");
  });

  it("hashes both headers into the shell digest input", () => {
    const input = shellCspDigestInput();
    expect(input).toContain(cspHeader());
    expect(input).toContain(netFrameCspHeader());
  });
});
