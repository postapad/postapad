import { describe, expect, it } from "vitest";
import { ATOM_FEED_URL, isAtomFeedUrl, parseAtomFeed } from "./feed";
import { pickUpdate, RELEASES_PAGE } from "./release";

const entry = (tag: string, href?: string, title?: string) => `<entry>
    <id>tag:github.com,2008:Repository/1/${tag}</id>
    <updated>2026-12-01T00:00:00Z</updated>
    <link rel="alternate" type="text/html" href="${href ?? `https://github.com/postapad/postapad/releases/tag/${tag}`}"/>
    <title>${title ?? `Postapad ${tag.slice(1)}`}</title>
    <content type="html">&lt;script&gt;alert(1)&lt;/script&gt;</content>
  </entry>`;
const feed = (...entries: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n<id>x</id>\n${entries.join("\n")}\n</feed>`;

describe("releases.atom parser", () => {
  it("reads v<semver> entries and builds the Release page from the tag", () => {
    const r = parseAtomFeed(feed(entry("v0.4.0"), entry("v0.3.0")));
    expect(r.ok && r.releases.map((x) => x.version)).toEqual(["0.4.0", "0.3.0"]);
    if (!r.ok) throw new Error("not ok");
    expect(r.releases[0]!.pageUrl).toBe(`${RELEASES_PAGE}/tag/v0.4.0`);
    expect(r.releases[0]!.notes).toBe("");
    expect(pickUpdate(r.releases, "0.3.0")?.version).toBe("0.4.0");
  });

  it("skips other release lines, pre-releases, foreign links and bad tags", () => {
    const r = parseAtomFeed(
      feed(
        entry("web-v1.0.0"),
        entry("v2.0.0-beta.1"),
        entry("v1.0.0", "https://evil.example/postapad/postapad/releases/tag/v9.0.0"),
        entry("v1.0.0", "https://github.com/postapad/postapad/releases/tag/v9.0.0/../x"),
        entry("v0.5.0"),
      ),
    );
    expect(r.ok && r.releases.map((x) => x.tag)).toEqual(["v0.5.0"]);
  });

  it("skips a bare tag and a title that is not the Release title", () => {
    const r = parseAtomFeed(
      feed(
        entry("v1.0.0", undefined, "v1.0.0"),
        entry("v1.1.0", undefined, "Postapad 9.9.9"),
        entry("v1.2.0"),
      ),
    );
    expect(r.ok && r.releases.map((x) => x.tag)).toEqual(["v1.2.0"]);
  });

  it("fails closed on a document that is not an Atom feed or is malformed", () => {
    expect(parseAtomFeed("<html><body>hi</body></html>")).toEqual({ ok: false, rule: "not-atom" });
    expect(parseAtomFeed('<feed xmlns="x"><entry><id>a</id>')).toEqual({
      ok: false,
      rule: "unclosed-entry",
    });
    const many = feed(...Array.from({ length: 101 }, () => entry("v1.0.0")));
    expect(parseAtomFeed(many)).toEqual({ ok: false, rule: "too-many" });
  });

  it("accepts exactly the feed address", () => {
    expect(isAtomFeedUrl(ATOM_FEED_URL)).toBe(true);
    for (const bad of [
      "https://github.com/postapad/postapad/releases",
      "https://github.com/postapad/postapad/releases.atom?x=1",
      "http://github.com/postapad/postapad/releases.atom",
      "https://github.com/other/postapad/releases.atom",
    ])
      expect(isAtomFeedUrl(bad)).toBe(false);
  });
});
