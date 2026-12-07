import { describe, expect, it } from "vitest";
import {
  CSP_DIRECTIVES,
  CSP_FRAMES_OFF,
  CSP_HEADER_ONLY,
  CSP_HEADER_OVERRIDES,
  cspHeader,
  cspMeta,
} from "../csp";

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
  "script-src": { sources: ["'self'"] },
  "style-src": { sources: ["'self'"] },
  "img-src": {
    sources: ["'self'", "data:", "blob:"],
    reason: "data: for tiny inline icons; blob: for locally created object URLs. No remote images.",
  },
  "font-src": { sources: ["'self'"] },
  "connect-src": {
    sources: ["'self'", "https:", "http://localhost:*", "http://127.0.0.1:*"],
    reason:
      "opt-in AI endpoints chosen by the user, the opt-in AI web search server (SearXNG, set by the user; no new source) and the opt-in git backup (GitHub API) (any https host, loopback http for local servers); a second policy added at startup narrows it to the providers (and web search server) configured then and, while a git repository is connected, the GitHub API, so with AI and git backup off only 'self' is reachable",
  },
  "worker-src": {
    sources: ["'self'"],
    reason: "the offline service worker is served from the app origin",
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
/** Bare scheme allowed only in connect-src (AI endpoints; see the reason there). */
const CONNECT_ONLY = ["https:"];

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

  it("allows network origins only in frame-src (https) and connect-src (loopback http)", () => {
    for (const [name, sources] of Object.entries(CSP_DIRECTIVES)) {
      const origins = sources.filter((s) => /^[a-z]+:\/\//.test(s));
      if (name === "frame-src") for (const o of origins) expect(o).toMatch(/^https:\/\//);
      else if (name === "connect-src")
        for (const o of origins) expect(o).toMatch(/^http:\/\/(localhost|127\.0\.0\.1):\*$/);
      else expect(origins, name).toEqual([]);
    }
  });

  it("keeps the desktop response header at connect-src 'self' (main makes the AI and GitHub requests)", () => {
    expect(cspHeader()).toContain("connect-src 'self';");
    expect(cspHeader()).not.toContain("connect-src 'self' https:");
    expect(cspMeta()).toContain("connect-src 'self' https: http://localhost:*");
    expect(CSP_HEADER_OVERRIDES).toEqual({ "connect-src": ["'self'"] });
  });

  it("serializes the checked-in policy into the meta tag and the header", () => {
    const meta = cspMeta().split("; ");
    expect(meta).toHaveLength(Object.keys(ALLOWED).length);
    expect(cspHeader()).toContain("frame-ancestors 'none'");
    expect(cspMeta()).not.toContain("frame-ancestors");
    expect(CSP_FRAMES_OFF).toBe("frame-src 'none'");
  });
});
