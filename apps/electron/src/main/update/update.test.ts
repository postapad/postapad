import { describe, expect, it } from "vitest";
import type { UpdateState } from "@postapad/core";
import {
  createUpdater,
  DEFAULT_FALLBACK_URL,
  DEFAULT_FEED_URL,
  isAllowedFallbackUrl,
  isAllowedFeedUrl,
  MAX_BODY_BYTES,
  type FetchLike,
  type UpdaterDeps,
} from "./checker";
import { MAX_NOTES, parseReleaseList, pickUpdate, RELEASES_PAGE } from "./release";
import { compareSemver, parseReleaseTag, parseSemver } from "./version";

const v = (s: string) => {
  const p = parseSemver(s);
  if (!p) throw new Error(`bad ${s}`);
  return p;
};

describe("version compare", () => {
  it("orders by major, minor, patch, then pre-release", () => {
    const order = [
      "0.0.0",
      "0.1.0-alpha",
      "0.1.0-alpha.1",
      "0.1.0-alpha.beta",
      "0.1.0-beta.2",
      "0.1.0-beta.11",
      "0.1.0-rc.1",
      "0.1.0",
      "0.1.1",
      "0.2.0",
      "0.10.0",
      "1.0.0",
    ];
    for (let i = 0; i < order.length - 1; i++) {
      expect(compareSemver(v(order[i]!), v(order[i + 1]!))).toBeLessThan(0);
      expect(compareSemver(v(order[i + 1]!), v(order[i]!))).toBeGreaterThan(0);
    }
    expect(compareSemver(v("1.2.3+build.5"), v("1.2.3"))).toBe(0);
  });

  it("rejects malformed versions and tags", () => {
    for (const bad of [
      "",
      "1",
      "1.2",
      "01.2.3",
      "1.2.3.4",
      "v1.2.3",
      "1.2.3-01",
      "1.2.3-",
      " 1.2.3",
      "x",
    ])
      expect(parseSemver(bad)).toBeNull();
    expect(parseSemver(123)).toBeNull();
    expect(parseSemver(`1.2.3-${"a".repeat(80)}`)).toBeNull();
    expect(parseReleaseTag("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, pre: [] });
    for (const bad of ["1.2.3", "web-v1.2.3", "V1.2.3", "v1.2", "vv1.2.3", null])
      expect(parseReleaseTag(bad)).toBeNull();
  });
});

const rel = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  name: `Postapad ${tag}`,
  body: `Notes of ${tag}`,
  draft: false,
  prerelease: false,
  html_url: "https://evil.example/",
  ...extra,
});

describe("release list validation", () => {
  it("accepts an empty list (no releases yet)", () => {
    expect(parseReleaseList([])).toEqual({ ok: true, releases: [] });
  });

  it("keeps only published v<semver> releases and builds the page URL from the tag", () => {
    const r = parseReleaseList([
      rel("v0.2.0"),
      rel("web-v9.0.0"),
      rel("v9.0.0", { draft: true }),
      rel("v8.0.0", { prerelease: true }),
      rel("v7.0.0-beta.1"),
      rel("v0.1.0", { body: null, name: null }),
    ]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.releases.map((x) => x.version)).toEqual(["0.2.0", "0.1.0"]);
    expect(r.releases[0]!.pageUrl).toBe(`${RELEASES_PAGE}/tag/v0.2.0`);
    expect(r.releases[1]!.notes).toBe("");
  });

  it("fails closed on a malformed response", () => {
    for (const bad of [
      null,
      {},
      "[]",
      { message: "Not Found" },
      [null],
      [rel("v1.0.0", { tag_name: 5 })],
      [rel("v1.0.0", { draft: "no" })],
      [rel("v1.0.0", { prerelease: undefined })],
      [rel("v1.0.0", { body: { html: "<b>" } })],
      [rel("v1.0.0", { name: 3 })],
      [rel("x".repeat(101))],
      Array.from({ length: 101 }, () => rel("v1.0.0")),
    ])
      expect(parseReleaseList(bad).ok).toBe(false);
  });

  it("caps long notes", () => {
    const r = parseReleaseList([rel("v1.0.0", { body: "x".repeat(MAX_NOTES + 50) })]);
    expect(r.ok && r.releases[0]!.notes.length).toBe(MAX_NOTES);
  });

  it("offers only a strictly newer version (no downgrade, no same version)", () => {
    const r = parseReleaseList([rel("v0.3.0"), rel("v0.5.0"), rel("v0.4.0")]);
    if (!r.ok) throw new Error("parse");
    expect(pickUpdate(r.releases, "0.3.0")?.version).toBe("0.5.0");
    expect(pickUpdate(r.releases, "0.5.0")).toBeNull();
    expect(pickUpdate(r.releases, "1.0.0")).toBeNull();
    expect(pickUpdate(r.releases, "0.5.0-beta.1")?.version).toBe("0.5.0");
    expect(pickUpdate(r.releases, "not-a-version")).toBeNull();
    expect(pickUpdate([], "0.1.0")).toBeNull();
  });
});

describe("feed address", () => {
  it("is https to the GitHub API only", () => {
    expect(isAllowedFeedUrl(DEFAULT_FEED_URL, false)).toBe(true);
    for (const bad of [
      "http://api.github.com/repos/postapad/postapad/releases",
      "https://api.github.com.evil.example/x",
      "https://github.com/postapad/postapad/releases",
      "https://api.github.com:8443/x",
      "https://user:pw@api.github.com/x",
      "file:///etc/passwd",
      "http://127.0.0.1:9999/x",
      "not a url",
    ])
      expect(isAllowedFeedUrl(bad, false)).toBe(false);
  });

  it("accepts a loopback test server only when allowed (unpackaged app)", () => {
    expect(isAllowedFeedUrl("http://127.0.0.1:9999/releases", true)).toBe(true);
    expect(isAllowedFeedUrl("http://localhost:9999/releases", true)).toBe(true);
    expect(isAllowedFeedUrl("http://192.168.1.2:9999/releases", true)).toBe(false);
  });
});

interface Reply {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  throws?: boolean;
}

function harness(replies: Reply[], over: Partial<UpdaterDeps> = {}) {
  const calls: { url: string; headers: Record<string, string>; redirect: string }[] = [];
  const states: UpdateState[] = [];
  const opened: string[] = [];
  const sleeps: number[] = [];
  const fetch: FetchLike = (url, init) => {
    calls.push({ url, headers: init.headers, redirect: init.redirect });
    const r = replies.shift() ?? { status: 200, body: "[]" };
    if (r.throws) return Promise.reject(new TypeError("fetch failed"));
    const headers = new Map(Object.entries(r.headers ?? {}));
    return Promise.resolve({
      status: r.status ?? 200,
      headers: { get: (n: string) => headers.get(n.toLowerCase()) ?? null },
      text: () => Promise.resolve(r.body ?? "[]"),
    });
  };
  const updater = createUpdater({
    currentVersion: "0.3.0",
    feedUrl: DEFAULT_FEED_URL,
    allowLocalFeed: false,
    fetch,
    log: { info: () => undefined, error: () => undefined },
    emit: (s) => states.push(s),
    openExternal: (u) => {
      opened.push(u);
      return Promise.resolve();
    },
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    ...over,
  });
  return { updater, calls, states, opened, sleeps };
}

describe("update checker", () => {
  it("makes no request until asked", () => {
    const h = harness([]);
    expect(h.calls).toHaveLength(0);
    expect(h.updater.state()).toEqual({ state: "idle" });
  });

  it("is disabled without a feed and then never requests anything", async () => {
    const h = harness([], { feedUrl: null });
    expect(await h.updater.check()).toEqual({ state: "disabled" });
    expect(h.calls).toHaveLength(0);
  });

  it("refuses a feed outside the allowlist without requesting it", async () => {
    const h = harness([], { feedUrl: "http://127.0.0.1:1/x" });
    expect((await h.updater.check()).state).toBe("error");
    expect(h.calls).toHaveLength(0);
  });

  it("reports up to date when there are no releases (empty list or 404)", async () => {
    const h = harness([{ body: "[]" }, { status: 404, body: '{"message":"Not Found"}' }]);
    expect(await h.updater.check()).toEqual({ state: "none" });
    expect(await h.updater.check()).toEqual({ state: "none" });
    expect(h.states.map((s) => s.state)).toEqual(["checking", "none", "checking", "none"]);
    expect(h.calls[0]!.redirect).toBe("error");
    expect(h.calls[0]!.headers["User-Agent"]).toBe("Postapad-desktop");
  });

  it("offers a newer release with notes, and download opens its Release page", async () => {
    const h = harness([{ body: JSON.stringify([rel("v0.4.0"), rel("v0.2.0")]) }]);
    expect(await h.updater.check()).toEqual({
      state: "available",
      version: "0.4.0",
      notes: "Notes of v0.4.0",
      notesUrl: `${RELEASES_PAGE}/tag/v0.4.0`,
    });
    await h.updater.download();
    expect(h.opened).toEqual([`${RELEASES_PAGE}/tag/v0.4.0`]);
  });

  it("does not offer an older release", async () => {
    const h = harness([{ body: JSON.stringify([rel("v0.2.0"), rel("v0.3.0")]) }]);
    expect(await h.updater.check()).toEqual({ state: "none" });
    await h.updater.download();
    expect(h.opened).toEqual([RELEASES_PAGE]);
  });

  it("retries network errors and server errors with backoff, then reports", async () => {
    const h = harness([
      { throws: true },
      { status: 503 },
      { body: JSON.stringify([rel("v1.0.0")]) },
    ]);
    expect((await h.updater.check()).state).toBe("available");
    expect(h.calls).toHaveLength(3);
    expect(h.sleeps).toEqual([1000, 2000]);

    const g = harness([{ throws: true }, { throws: true }, { throws: true }]);
    expect(await g.updater.check()).toEqual({
      state: "error",
      message: "network",
      releasesUrl: RELEASES_PAGE,
    });
    expect(g.calls).toHaveLength(3);
  });

  it("does not retry a rate limit or a client error", async () => {
    const h = harness([{ status: 403, headers: { "x-ratelimit-remaining": "0" } }]);
    expect(await h.updater.check()).toMatchObject({ state: "error", message: "rate-limited" });
    expect(h.calls).toHaveLength(1);
  });

  it("times out a request that hangs", async () => {
    let aborted = false;
    const h = harness([], {
      timeoutMs: 5,
      attempts: 1,
      fetch: (_u, init) =>
        new Promise((_res, rej) => {
          init.signal.addEventListener("abort", () => {
            aborted = true;
            rej(new Error("aborted"));
          });
        }),
    });
    expect(await h.updater.check()).toMatchObject({ state: "error", message: "timeout" });
    expect(aborted).toBe(true);
  });

  it("rejects responses that are not JSON, malformed or too large", async () => {
    const big = "x".repeat(MAX_BODY_BYTES + 1);
    for (const r of [
      { body: "<html>" },
      { body: '{"message":"x"}' },
      { body: big },
      { body: "[]", headers: { "content-length": String(MAX_BODY_BYTES + 1) } },
    ]) {
      const h = harness([r], { attempts: 1 });
      const s = await h.updater.check();
      expect(s.state).toBe("error");
    }
  });

  it("caps the decoded body: a gzip Content-Length counts compressed bytes", async () => {
    // The GitHub API gzips its JSON; fetch hands over the decoded text, the header keeps the compressed length.
    const encoded = { "content-encoding": "gzip" };
    const fine = harness(
      [{ body: "[]", headers: { ...encoded, "content-length": String(MAX_BODY_BYTES + 1) } }],
      { attempts: 1 },
    );
    expect((await fine.updater.check()).state).toBe("none");
    const big = harness(
      [{ body: "x".repeat(MAX_BODY_BYTES + 1), headers: { ...encoded, "content-length": "20" } }],
      { attempts: 1 },
    );
    expect(await big.updater.check()).toMatchObject({ state: "error", message: "too-large" });
  });

  it("counts bytes, not characters, and stops reading a streamed body at the cap", async () => {
    // 700k three-byte characters are 2.1 MB although they are fewer than 2 MiB characters.
    const wide = "€".repeat(700_000);
    const h = harness([{ body: wide }], { attempts: 1 });
    expect((await h.updater.check()).state).toBe("error");

    let cancelled = false;
    let reads = 0;
    const chunk = new Uint8Array(512 * 1024);
    const h2 = harness([], {
      attempts: 1,
      fetch: () =>
        Promise.resolve({
          status: 200,
          headers: { get: () => null },
          text: () => Promise.reject(new Error("must not buffer")),
          body: {
            getReader: () => ({
              read: () => {
                reads++;
                return Promise.resolve({ done: false, value: chunk });
              },
              cancel: () => {
                cancelled = true;
                return Promise.resolve();
              },
            }),
          },
        }),
    });
    expect((await h2.updater.check()).state).toBe("error");
    expect(cancelled).toBe(true);
    expect(reads).toBe(5);
  });

  it("runs the web-layer check together with every check, and neither before one is asked for", async () => {
    let webChecks = 0;
    let release: () => void = () => undefined;
    const web = {
      check: () => {
        webChecks++;
        return new Promise<void>((r) => {
          release = r;
        });
      },
    };
    const h = harness([{ body: "[]" }, { body: "[]" }], { web });
    expect(webChecks).toBe(0);
    expect(h.calls).toHaveLength(0);
    const first = h.updater.check();
    const overlapping = h.updater.check();
    expect(webChecks).toBe(1);
    // The installer check starts at once, not after the web check.
    await Promise.resolve();
    expect(h.calls).toHaveLength(1);
    release();
    expect((await first).state).toBe("none");
    await overlapping;
    // A failing web check never fails the installer check.
    web.check = () => {
      webChecks++;
      return Promise.reject(new Error("x"));
    };
    expect((await h.updater.check()).state).toBe("none");
    expect(webChecks).toBe(2);
  });

  it("shares one request between overlapping checks", async () => {
    const h = harness([{ body: "[]" }]);
    await Promise.all([h.updater.check(), h.updater.check()]);
    expect(h.calls).toHaveLength(1);
  });
});

describe("rate-limit fallback", () => {
  const limited = (reset?: number): Reply => ({
    status: 403,
    headers: {
      "x-ratelimit-remaining": "0",
      ...(reset === undefined ? {} : { "x-ratelimit-reset": String(reset) }),
    },
  });
  const atom = (tag: string): Reply => ({
    body: `<feed xmlns="http://www.w3.org/2005/Atom"><entry><link href="https://github.com/postapad/postapad/releases/tag/${tag}"/><title>Postapad ${tag.slice(1)}</title></entry></feed>`,
  });
  const NOW = 1_800_000_000_000;
  const over = (): Partial<UpdaterDeps> => ({ fallbackUrl: DEFAULT_FALLBACK_URL, now: () => NOW });

  it("allows github.com for the feed path only", () => {
    expect(isAllowedFallbackUrl(DEFAULT_FALLBACK_URL, false)).toBe(true);
    expect(isAllowedFallbackUrl("https://github.com/postapad/postapad/releases", false)).toBe(
      false,
    );
    expect(isAllowedFallbackUrl("https://api.github.com/x", true)).toBe(false);
    expect(isAllowedFeedUrl(DEFAULT_FALLBACK_URL, false)).toBe(false);
  });

  it("reads the feed when the API is rate limited (403 and 429)", async () => {
    for (const first of [limited(), { status: 429 }]) {
      const h = harness([first, atom("v0.9.0")], over());
      expect(await h.updater.check()).toEqual({
        state: "available",
        version: "0.9.0",
        notes: "",
        notesUrl: `${RELEASES_PAGE}/tag/v0.9.0`,
      });
      expect(h.calls.map((c) => c.url)).toEqual([DEFAULT_FEED_URL, DEFAULT_FALLBACK_URL]);
      expect(h.calls[1]!.redirect).toBe("error");
    }
  });

  it("does not use the fallback for other failures", async () => {
    const h = harness([{ status: 403 }], over());
    expect(await h.updater.check()).toMatchObject({ state: "error", message: "http-403" });
    expect(h.calls).toHaveLength(1);
  });

  it("reports the limit with the reset time when the feed fails too", async () => {
    const reset = NOW / 1000 + 600;
    const h = harness([limited(reset), { status: 429 }], over());
    expect(await h.updater.check()).toEqual({
      state: "error",
      message: "rate-limited",
      releasesUrl: RELEASES_PAGE,
      resetAt: reset * 1000,
    });
    const g = harness(
      [limited(reset), { throws: true }, { throws: true }, { throws: true }],
      over(),
    );
    expect(await g.updater.check()).toMatchObject({ message: "rate-limited" });
  });

  it("does not ask the API again before the reset, only the feed", async () => {
    let t = NOW;
    const reset = NOW / 1000 + 600;
    const h = harness(
      [limited(reset), atom("v0.9.0"), atom("v0.9.0"), { body: JSON.stringify([rel("v1.0.0")]) }],
      { fallbackUrl: DEFAULT_FALLBACK_URL, now: () => t },
    );
    await h.updater.check();
    t += 60_000;
    await h.updater.check();
    expect(h.calls.map((c) => c.url)).toEqual([
      DEFAULT_FEED_URL,
      DEFAULT_FALLBACK_URL,
      DEFAULT_FALLBACK_URL,
    ]);
    t = reset * 1000 + 1;
    expect(await h.updater.check()).toMatchObject({ state: "available", version: "1.0.0" });
    expect(h.calls[3]!.url).toBe(DEFAULT_FEED_URL);
  });

  it("falls back to a default pause when the limit names no reset", async () => {
    const h = harness([limited(), atom("v0.9.0")], over());
    await h.updater.check();
    const g = harness([limited(), { status: 503 }, { status: 503 }, { status: 503 }], over());
    expect(await g.updater.check()).toMatchObject({ resetAt: NOW + 10 * 60_000 });
  });

  it("clamps a far-away reset to one hour", async () => {
    const h = harness([limited(NOW / 1000 + 86_400), { status: 429 }], over());
    expect(await h.updater.check()).toMatchObject({ resetAt: NOW + 60 * 60_000 });
  });
});
