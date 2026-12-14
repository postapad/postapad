import { describe, expect, it } from "vitest";
import { CSP_DIRECTIVES, framesOffPolicy, EMBED_FRAME_ORIGINS, cspHeader, cspMeta } from "../csp";
import { embedFor, parseStart } from "../src/embeds/providers";
import { MAX_LINK_ITEMS, linkItems } from "../src/embeds/links";

describe("embed allowlist", () => {
  it("maps YouTube links to the privacy-enhanced player", () => {
    const id = "dQw4w9WgXcQ";
    const want = `https://www.youtube-nocookie.com/embed/${id}`;
    for (const url of [
      `https://www.youtube.com/watch?v=${id}`,
      `https://youtube.com/watch?v=${id}&list=x`,
      `https://m.youtube.com/watch?v=${id}`,
      `http://www.youtube.com/watch?v=${id}`,
      `https://youtu.be/${id}`,
      `https://www.youtube.com/shorts/${id}`,
      `https://www.youtube.com/embed/${id}`,
      `https://www.youtube-nocookie.com/embed/${id}`,
    ])
      expect(embedFor(url), url).toEqual({ provider: "youtube", src: want });
    expect(embedFor(`https://youtu.be/${id}?t=90`)?.src).toBe(`${want}?start=90`);
    expect(embedFor(`https://www.youtube.com/watch?v=${id}&t=1m30s`)?.src).toBe(`${want}?start=90`);
  });

  it("maps Vimeo links to the player with do-not-track", () => {
    expect(embedFor("https://vimeo.com/76979871")).toEqual({
      provider: "vimeo",
      src: "https://player.vimeo.com/video/76979871?dnt=1",
    });
    expect(embedFor("https://vimeo.com/76979871/ab12cd34ef")?.src).toBe(
      "https://player.vimeo.com/video/76979871?h=ab12cd34ef&dnt=1",
    );
    expect(embedFor("https://player.vimeo.com/video/76979871")?.src).toBe(
      "https://player.vimeo.com/video/76979871?dnt=1",
    );
  });

  it("rejects everything else", () => {
    for (const url of [
      "https://example.com/watch?v=dQw4w9WgXcQ",
      "https://www.youtube.com/watch?v=short",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ%22onload",
      "https://www.youtube.com/channel/UCabc",
      "https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ",
      "https://user@www.youtube.com/watch?v=dQw4w9WgXcQ",
      "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ",
      "javascript:alert(1)//youtu.be/dQw4w9WgXcQ",
      "ftp://youtu.be/dQw4w9WgXcQ",
      "https://vimeo.com/channels/staffpicks/76979871",
      "https://vimeo.com/abc",
      "https://vimeo.com/76979871/not-a-hash!",
      "not a url",
    ])
      expect(embedFor(url), url).toBeNull();
  });

  it("parses start times", () => {
    expect(parseStart("45")).toBe(45);
    expect(parseStart("1h2m3s")).toBe(3723);
    expect(parseStart("2m")).toBe(120);
    expect(parseStart("")).toBeNull();
    expect(parseStart("x")).toBeNull();
    expect(parseStart(null)).toBeNull();
  });

  it("every player URL is on an origin the CSP frame-src lists, and nothing else is listed", () => {
    const frameSrc = CSP_DIRECTIVES["frame-src"]!;
    expect(frameSrc).toEqual(["'self'", ...EMBED_FRAME_ORIGINS]);
    for (const url of ["https://youtu.be/dQw4w9WgXcQ", "https://vimeo.com/76979871"])
      expect(EMBED_FRAME_ORIGINS).toContain(new URL(embedFor(url)!.src).origin);
    expect(cspMeta()).toContain(`frame-src 'self' ${EMBED_FRAME_ORIGINS.join(" ")}`);
    expect(cspHeader()).toContain("frame-src 'self'");
    // The startup lock blocks every frame; connect-src is own-origin plus the opt-in AI endpoints (see the CSP test).
    expect(framesOffPolicy()).toBe("frame-src 'none'");
    expect(CSP_DIRECTIVES["connect-src"]?.[0]).toBe("'self'");
  });
});

describe("linkItems", () => {
  it("lists web links with the written title and the host, in body order", () => {
    const body = [
      "# Notes",
      "Read [the *spec* \\[draft\\]](https://Example.com/a/b?c=1) today.",
      "Bare https://www.example.org/x and <https://docs.example.net/y>.",
      "Video [talk](https://youtu.be/dQw4w9WgXcQ)",
    ].join("\n");
    const items = linkItems(body);
    expect(items.map((i) => [i.title, i.host])).toEqual([
      ["the *spec* [draft]", "example.com"],
      [null, "www.example.org"],
      [null, "docs.example.net"],
      ["talk", "youtu.be"],
    ]);
    expect(items[3]!.embed?.provider).toBe("youtube");
    expect(items[0]!.embed).toBeNull();
  });

  it("skips images, mail links, other schemes and code", () => {
    const body = [
      "![pic](https://example.com/p.png)",
      "<mailto:a@example.com> and a@example.com",
      "[x](javascript:alert(1)) [y](file:///etc/passwd)",
      "`https://example.com/code`",
      "```",
      "https://example.com/fenced",
      "```",
    ].join("\n");
    expect(linkItems(body)).toEqual([]);
  });

  it("keeps one item per URL and takes a later title", () => {
    const body =
      "https://example.com/a\n\n[Alpha](https://example.com/a) [Again](https://example.com/a)";
    expect(linkItems(body)).toEqual([
      { url: "https://example.com/a", host: "example.com", title: "Alpha", embed: null },
    ]);
  });

  it("caps the list", () => {
    const body = Array.from({ length: 80 }, (_, i) => `https://example.com/${i}`).join("\n\n");
    expect(linkItems(body)).toHaveLength(MAX_LINK_ITEMS);
  });
});
