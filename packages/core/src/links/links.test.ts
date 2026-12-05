import { describe, expect, it } from "vitest";
import { findLabels } from "../content/labels";
import {
  findLinks,
  formatNoteLink,
  formatQuote,
  isOpenableUrl,
  parseNoteLinkInside,
} from "./index";

const ID = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const raw = (body: string) => findLinks(body).notes.map((n) => body.slice(n.from, n.to));
const urls = (body: string) => findLinks(body).urls.map((u) => [u.kind, u.href, u.url]);

describe("note link grammar", () => {
  it("reads id links with text and anchor, ids case-insensitively", () => {
    const [l] = findLinks(`see [[${ID.toLowerCase()}#Plan B|the plan]] now`).notes;
    expect(l).toEqual({
      from: 4,
      to: 4 + 2 + 26 + 7 + 9 + 2,
      target: { kind: "id", id: ID },
      anchor: "Plan B",
      text: "the plan",
      quote: false,
    });
  });
  it("other targets are title links; whitespace is trimmed; empty parts are null", () => {
    expect(parseNoteLinkInside(" Shopping ideas | ")).toEqual({
      target: { kind: "title", title: "Shopping ideas" },
      anchor: null,
      text: null,
    });
    expect(parseNoteLinkInside(`${ID}#`)?.anchor).toBeNull();
    expect(parseNoteLinkInside("01JFD3Q8ZK7W2N5V9XGMRT4B6")?.target.kind).toBe("title");
  });
  it("the first unescaped | and # split; escapes are removed", () => {
    expect(parseNoteLinkInside("a\\|b|c|d")).toEqual({
      target: { kind: "title", title: "a|b" },
      anchor: null,
      text: "c|d",
    });
    expect(parseNoteLinkInside("C\\# notes#x#y|t#")).toEqual({
      target: { kind: "title", title: "C# notes" },
      anchor: "x#y",
      text: "t#",
    });
  });
  it("is not a link: empty target, line break, unescaped bracket inside, escaped opener", () => {
    for (const b of [
      "[[]]",
      "[[ |x]]",
      "[[#a]]",
      "[[a\nb]]",
      "[[a]b]]",
      "[[a[b]]",
      "\\[[a]]",
      "[[a]",
    ])
      expect(raw(b)).toEqual([]);
    expect(raw("[[a\\]b]] [[a\\[b]]")).toEqual(["[[a\\]b]]", "[[a\\[b]]"]);
  });
  it("extra brackets around a link", () => {
    expect(raw("[[[a]]]")).toEqual(["[[a]]"]);
    expect(raw("![[a]] and [[a]]]]")).toEqual(["[[a]]"]); // `![[a]]` is an embed (6.5)
  });
  it("not in code spans, fenced (also unclosed), indented code or HTML blocks", () => {
    expect(raw("`[[a]]` ``x [[b]] `` [[c]]")).toEqual(["[[c]]"]);
    expect(raw("```\n[[a]]\n```\n[[b]]\n\n```\n[[c]]")).toEqual(["[[b]]"]);
    expect(raw("p\n\n    [[a]]\n\n<div>\n[[b]]\n</div>\n\n[[c]]")).toEqual(["[[c]]"]);
  });
  it("in headings, lists, tasks, quotes and table rows (\\| as separator)", () => {
    const b = `# [[h]]\n- [ ] [[t]]\n> [[q]]\n\n| a | b |\n| - | - |\n| [[${ID}\\|x]] | y |\n`;
    const s = findLinks(b);
    expect(s.notes.map((n) => (n.target.kind === "id" ? n.text : n.target.title))).toEqual([
      "h",
      "t",
      "q",
      "x",
    ]);
    expect(b.slice(s.notes[3]!.from, s.notes[3]!.to)).toBe(`[[${ID}\\|x]]`);
  });
  it("offsets are UTF-16 and survive CRLF and Korean text", () => {
    const b = "가나 😀\r\n다 [[메모|글]]\r\n";
    const [l] = findLinks(b).notes;
    expect(b.slice(l!.from, l!.to)).toBe("[[메모|글]]");
  });
  it("a code span opened before a link wins; backticks inside a link are text", () => {
    expect(raw("`a [[b]] c` [[d`e]]")).toEqual(["[[d`e]]"]);
  });
});

describe("quotes", () => {
  it("a block quote whose first line is one note link quotes that note", () => {
    const b = `Intro\n\n> [[${ID}|Source]]\n> line one\n>\n> line two\n\nMy comment.\n`;
    const s = findLinks(b);
    expect(s.notes[0]!.quote).toBe(true);
    expect(s.quotes).toEqual([
      { link: 0, from: 7, to: b.indexOf("\n\nMy"), text: "line one\n\nline two" },
    ]);
  });
  it("not a quote: more text on the line, not the first quote line, outside a quote", () => {
    const s = findLinks(`> see [[a]]\n\n> x\n> [[b]]\n\n[[c]]\n- > [[d]]\n`);
    expect(s.notes.map((n) => n.quote)).toEqual([false, false, false, false]);
    expect(s.quotes).toEqual([]);
  });
  it("formatQuote writes what findLinks reads back", () => {
    const q = formatQuote(ID, "Plan [v2]", "first\n\nsecond", "\r\n");
    expect(q).toBe(`> [[${ID}|Plan \\[v2\\]]]\r\n> first\r\n>\r\n> second\r\n`);
    const s = findLinks(q + "\r\ncomment");
    expect(s.notes[0]!.text).toBe("Plan [v2]");
    expect(s.quotes[0]!.text).toBe("first\n\nsecond");
  });
});

describe("formatNoteLink", () => {
  it("writes upper-case ids, escapes text, omits empty parts", () => {
    expect(formatNoteLink(ID.toLowerCase())).toBe(`[[${ID}]]`);
    expect(formatNoteLink(ID, { text: "  " })).toBe(`[[${ID}]]`);
    expect(formatNoteLink(ID, { text: "a]] `b` <c> \\ | #" })).toBe(
      `[[${ID}|a\\]\\] \\\`b\\\` \\<c> \\\\ | #]]`,
    );
    expect(formatNoteLink(ID, { text: "x\r\ny" + String.fromCharCode(0x2028) + "z" })).toBe(
      `[[${ID}|x y z]]`,
    );
    expect(formatNoteLink(ID, { anchor: "A|B#C", text: "t" })).toBe(`[[${ID}#A\\|B\\#C|t]]`);
    expect(() => formatNoteLink("nope")).toThrow(RangeError);
  });
  it("in a table row every | gets a backslash", () => {
    expect(formatNoteLink(ID, { text: "a|b", table: true })).toBe(`[[${ID}\\|a\\|b]]`);
    expect(formatNoteLink(ID, { anchor: "x|y", table: true })).toBe(`[[${ID}#x\\\\|y]]`);
  });
  it("round trip: what is written reads back as the same parts", () => {
    for (const text of [
      "plain",
      "a]]b",
      "[x]",
      "tick ` here",
      "back\\slash",
      "pipe | hash #",
      "한글 😀",
    ]) {
      for (const table of [false, true]) {
        const link = formatNoteLink(ID, { text, anchor: text, table });
        const body = table ? `| h |\n| - |\n| ${link} |\n` : `x ${link} y\n`;
        const [l] = findLinks(body).notes;
        expect(l, `${text} table=${table}`).toMatchObject({
          text,
          anchor: text,
          target: { id: ID },
        });
      }
    }
  });
});

describe("URL links", () => {
  it("inline links and images, with <dest>, titles and balanced parentheses", () => {
    expect(
      urls(
        '[a](https://x.org/p) ![i](img.png "t") [b](<https://y.org/a b>) [c](https://w.org/a_(b))',
      ),
    ).toEqual([
      ["inline", "https://x.org/p", "https://x.org/p"],
      ["inline", "img.png", "img.png"],
      ["inline", "https://y.org/a b", "https://y.org/a b"],
      ["inline", "https://w.org/a_(b)", "https://w.org/a_(b)"],
    ]);
    expect(findLinks("![i](a.png)").urls[0]).toMatchObject({
      image: true,
      from: 0,
      openable: false,
    });
  });
  it("autolinks, email autolinks, bare URLs and definitions", () => {
    expect(
      urls("<https://a.org> <me@b.org> www.c.org/x. (https://d.org/y) x\n\n[r]: <https://e.org>"),
    ).toEqual([
      ["autolink", "https://a.org", "https://a.org"],
      ["autolink", "me@b.org", "mailto:me@b.org"],
      ["bare", "www.c.org/x", "http://www.c.org/x"],
      ["bare", "https://d.org/y", "https://d.org/y"],
      ["definition", "https://e.org", "https://e.org"],
    ]);
  });
  it("bare URLs need a boundary and a valid domain; trailing punctuation is dropped", () => {
    expect(urls("xhttps://a.org http://localhost:3000 https://a.b_c.org https://a.org?!")).toEqual([
      ["bare", "https://a.org", "https://a.org"],
    ]);
    expect(urls("HTTPS://A.ORG/x&amp; *https://b.org*")).toEqual([
      ["bare", "HTTPS://A.ORG/x", "HTTPS://A.ORG/x"],
      ["bare", "https://b.org", "https://b.org"],
    ]);
  });
  it("no URL inside code, inside a note link, or inside an inline link's text", () => {
    expect(urls("`https://a.org` [[https://b.org]] [https://c.org](https://d.org)")).toEqual([
      ["inline", "https://d.org", "https://d.org"],
    ]);
  });
  it("links cannot contain links; a note link inside link text is kept", () => {
    const s = findLinks("[a [b](u1)](u2) [see [[n]]](https://x.org)");
    expect(s.urls.map((u) => u.href)).toEqual(["u1", "https://x.org"]);
    expect(s.notes).toHaveLength(1);
  });
  it("only http(s):// and mailto: are openable", () => {
    for (const u of ["https://a.org", "HTTP://a.org", "mailto:me@a.org"])
      expect(isOpenableUrl(u)).toBe(true);
    for (const u of [
      "javascript:alert(1)",
      "data:text/html,x",
      "file:///etc/passwd",
      "https:a.org",
      "//a.org",
      "note.md",
      " https://a.org",
      "https://a.org/\u0000",
    ])
      expect(isOpenableUrl(u)).toBe(false);
  });
});

describe("labels and note links", () => {
  it("[[name]] is a note link, not a label; other brackets around a label still are", () => {
    const set = ["중요"];
    expect(findLabels("[[중요]] [중요] [x [중요]] \\[[중요]]", set).map((l) => l.from)).toEqual([
      7, 15, 23,
    ]);
  });
});

describe("pathological input", () => {
  it("destination parentheses nest at most 32 deep", () => {
    expect(findLinks(`[a](${"(".repeat(32)}x${")".repeat(32)})`).urls).toHaveLength(1);
    expect(findLinks(`[a](${"(".repeat(33)}x${")".repeat(33)})`).urls).toHaveLength(0);
  });

  it("bare URL starts inside one host run or token keep their meaning", () => {
    const hrefs = (s: string) => findLinks(s).urls.map((u) => u.href);
    expect(hrefs("_www.x_y_www.b")).toEqual(["www.b"]);
    expect(hrefs("*www.a.b._/*www.c.d")).toEqual(["www.c.d"]);
    expect(hrefs("*www.a.b._))*www.c.d._).")).toEqual(["www.c.d"]);
    expect(hrefs("*www.a.b._)&amp;.")).toEqual(["www.a.b"]);
    expect(hrefs("x `` `a` ``` b `` https://a.b")).toEqual(["https://a.b"]);
  });

  it("long runs of openers, links and bare URL starts stay fast", () => {
    const start = Date.now();
    findLinks("[](".repeat(30000));
    findLinks("[[[a]]" + "[b](c)".repeat(30000));
    findLinks("(www.".repeat(30000));
    findLinks("https://a.b" + ")".repeat(30000));
    findLinks("https://a.b" + "&a;".repeat(30000));
    findLinks("> " + "[[a]] ".repeat(30000));
    findLinks("_www.".repeat(30000));
    findLinks("*www.a._/".repeat(30000));
    findLinks("*www.a._(".repeat(30000) + ")".repeat(30000));
    let ticks = "[";
    for (let n = 1; ticks.length < 300000; n++) ticks += "`".repeat(n) + "x";
    findLinks(ticks + "y".repeat(300000));
    expect(Date.now() - start).toBeLessThan(3000);
  });
});
