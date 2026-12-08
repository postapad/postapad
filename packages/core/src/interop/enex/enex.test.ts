import { describe, expect, it } from "vitest";
import { parseNote } from "../../format/parse";
import type { Ulid } from "../../format/types";
import { decodeUtf8, encodeUtf8 } from "../common";
import type { ConvertContext, ConvertResult, ExportNote } from "../types";
import { decodeBase64, encodeBase64, md5Hex } from "./bytes";
import { enexExporter, enexImporter } from "./index";
import { MAX_MARKUP_DEPTH, tokenizeMarkup, tokenizePositioned } from "./tokenizer";

const NOW = Date.parse("2026-12-08T01:00:00Z");
const IDS = [
  "01JFD3Q8ZK7W2N5V9XGMRT4C01",
  "01JFD3Q8ZK7W2N5V9XGMRT4C02",
  "01JFD3Q8ZK7W2N5V9XGMRT4C03",
  "01JFD3Q8ZK7W2N5V9XGMRT4C04",
] as Ulid[];

function context(): ConvertContext & { used: () => number } {
  let n = 0;
  return {
    now: NOW,
    offsetMinutes: 540,
    newId: () => {
      const id = IDS[n++];
      if (id === undefined) throw new Error("too many ids");
      return id;
    },
    used: () => n,
  };
}

const file = (path: string, text: string): { path: string; bytes: Uint8Array } => ({
  path,
  bytes: encodeUtf8(text),
});

/** One ENEX file holding one note with this ENML content (inside CDATA) and extra note elements. */
const enex = (content: string, extra = ""): string =>
  '<?xml version="1.0" encoding="UTF-8"?>\n<en-export><note><title>T</title>' +
  `<content><![CDATA[${content}]]></content>${extra}</note></en-export>\n`;

const run = (text: string): ConvertResult =>
  enexImporter.convert([file("a.enex", text)], context());

const bodyOf = (text: string): string => text.slice(text.indexOf("\n---\n") + 5);

/** Body of the single note made from this ENML. */
const convertEnml = (enml: string): { body: string; result: ConvertResult } => {
  const result = run(enex(enml));
  expect(result.notes).toHaveLength(1);
  return { body: bodyOf(result.notes[0]!.text), result };
};

/** Deterministic PRNG for the fuzz tests. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("md5Hex", () => {
  it("matches the RFC 1321 test suite", () => {
    const cases: [string, string][] = [
      ["", "d41d8cd98f00b204e9800998ecf8427e"],
      ["a", "0cc175b9c0f1b6a831c399e269772661"],
      ["abc", "900150983cd24fb0d6963f7d28e17f72"],
      ["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
      ["abcdefghijklmnopqrstuvwxyz", "c3fcd3d76192e4007dfb496cca67e13b"],
      [
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
        "d174ab98d277d9f5a5611c2c9f419d9f",
      ],
      ["1234567890".repeat(8), "57edf4a22be3c955ac49da2e2107b67a"],
      ["The quick brown fox jumps over the lazy dog", "9e107d9d372bb6826bd81d3542a419d6"],
    ];
    for (const [input, hash] of cases) expect(md5Hex(encodeUtf8(input))).toBe(hash);
  });
  it("hashes the fixture resource as its en-media hash", () => {
    expect(md5Hex(encodeUtf8("synthetic map image\n"))).toBe("f6bee29896a34aee64baeee29bcb0919");
  });
});

describe("base64", () => {
  it("decodes with whitespace and optional padding, rejects other characters", () => {
    expect(decodeUtf8(decodeBase64("c3ludGhldGlj\n  IG1hcCBpbWFnZQo=\r\n")!)).toBe(
      "synthetic map image\n",
    );
    expect(decodeBase64("QQ")).toEqual(Uint8Array.from([65]));
    expect(decodeBase64("QQ==")).toEqual(Uint8Array.from([65]));
    expect(decodeBase64("Q")).toBeNull();
    expect(decodeBase64("QQ==QQ==")).toBeNull();
    expect(decodeBase64("QQ!=")).toBeNull();
    expect(decodeBase64("")).toEqual(new Uint8Array());
  });
  it("round-trips any bytes", () => {
    const rnd = prng(7);
    for (let len = 0; len < 40; len++) {
      const bytes = Uint8Array.from({ length: len }, () => Math.floor(rnd() * 256));
      expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes);
    }
  });
});

describe("tokenizeMarkup", () => {
  it("reads tags, attributes, text, CDATA and skips comments, PIs and DOCTYPE", () => {
    expect(
      tokenizeMarkup(
        '<?xml version="1.0"?><!DOCTYPE en-note SYSTEM "x.dtd"><!-- c --><DIV Class=\'a\' data-x=b hidden>' +
          "a &amp; b<br/></div><![CDATA[<raw>&amp;]]>",
      ),
    ).toEqual([
      {
        kind: "start",
        name: "div",
        attrs: [
          ["class", "a"],
          ["data-x", "b"],
          ["hidden", ""],
        ],
        selfClosing: false,
      },
      { kind: "text", text: "a & b" },
      { kind: "start", name: "br", attrs: [], selfClosing: true },
      { kind: "end", name: "div" },
      { kind: "cdata", text: "<raw>&amp;" },
    ]);
  });

  it("expands only the fixed entity table and valid character references", () => {
    const [t] = tokenizeMarkup(
      "&lt;&nbsp;&mdash;&#65;&#x1F600;&#0;&#xD800;&#x110000;&unknown;&constructor;&;& x",
    );
    expect(t).toEqual({
      kind: "text",
      text: "<\u00a0\u2014A\u{1F600}\ufffd\ufffd\ufffd&unknown;&constructor;&;& x",
    });
  });

  it("never resolves DTD entities: billion laughs and external entities stay as written", () => {
    const dtd =
      '<!DOCTYPE r [\n<!ENTITY lol "lol">\n<!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;">\n' +
      '<!ENTITY xxe SYSTEM "file:///etc/passwd">\n<!ENTITY % pe SYSTEM "http://example.invalid/x.dtd"> %pe;\n]>';
    expect(tokenizeMarkup(`${dtd}<r a="&lol2;">&lol2;&xxe;</r>`)).toEqual([
      { kind: "start", name: "r", attrs: [["a", "&lol2;"]], selfClosing: false },
      { kind: "text", text: "&lol2;&xxe;" },
      { kind: "end", name: "r" },
    ]);
  });

  it("keeps malformed markup as text and never throws", () => {
    expect(tokenizeMarkup("a < b <3 <a href='x>")).toEqual([
      { kind: "text", text: "a < b <3 <a href='x>" },
    ]);
    expect(tokenizeMarkup("<![CDATA[open")).toEqual([{ kind: "text", text: "<![CDATA[open" }]);
    expect(tokenizeMarkup("x<!-- open")).toEqual([{ kind: "text", text: "x<!-- open" }]);
    expect(tokenizeMarkup("<a></b></a>")).toEqual([
      { kind: "start", name: "a", attrs: [], selfClosing: false },
      { kind: "end", name: "b" },
      { kind: "end", name: "a" },
    ]);
  });

  it("joins split CDATA sections the way ENEX writes `]]>`", () => {
    const tokens = tokenizeMarkup("<![CDATA[a]]]]><![CDATA[>b]]>");
    expect(tokens.map((t) => (t.kind === "cdata" ? t.text : "")).join("")).toBe("a]]>b");
  });

  it("flattens nesting deeper than the limit and keeps the text", () => {
    const depth = 5000;
    const tokens = tokenizeMarkup(`${"<i>".repeat(depth)}deep${"</i>".repeat(depth)}<b>after</b>`);
    expect(tokens.filter((t) => t.kind === "start" && t.name === "i")).toHaveLength(
      MAX_MARKUP_DEPTH,
    );
    expect(tokens.filter((t) => t.kind === "end" && t.name === "i")).toHaveLength(MAX_MARKUP_DEPTH);
    expect(tokens).toContainEqual({ kind: "text", text: "deep" });
    expect(tokens.slice(-3)).toEqual([
      { kind: "start", name: "b", attrs: [], selfClosing: false },
      { kind: "text", text: "after" },
      { kind: "end", name: "b" },
    ]);
  });

  it("reads a huge attribute value in one pass", () => {
    const big = "x".repeat(4_000_000);
    const [t] = tokenizeMarkup(`<div title="${big}">`);
    expect(t?.kind === "start" ? t.attrs[0]![1].length : 0).toBe(big.length);
  });

  it("stays linear on many unclosed constructs", () => {
    // Each of these used to be a quadratic pattern for naive tokenizers; all must finish quickly.
    for (const unit of ['<a x="', "<!--", "<![CDATA[", "<?", "<!DOCTYPE [", "<a ", "&amp"]) {
      const tokens = tokenizePositioned(unit.repeat(50_000));
      expect(tokens.length).toBeGreaterThan(0);
    }
  });

  it("fuzz: random and truncated input never throws, ranges are ordered and cover the input", () => {
    const parts = [
      "<",
      ">",
      "/",
      "!",
      "?",
      "-",
      "[",
      "]",
      "CDATA",
      "=",
      '"',
      "'",
      "&",
      ";",
      "#x",
      "amp",
      "div",
      " ",
      "a",
      "\n",
    ];
    const rnd = prng(42);
    for (let k = 0; k < 400; k++) {
      let s = "";
      const len = Math.floor(rnd() * 60);
      for (let i = 0; i < len; i++) s += parts[Math.floor(rnd() * parts.length)]!;
      const tokens = tokenizePositioned(s);
      let at = 0;
      for (const t of tokens) {
        expect(t.from).toBeGreaterThanOrEqual(at);
        expect(t.to).toBeGreaterThan(t.from);
        at = t.to;
      }
      expect(at).toBeLessThanOrEqual(s.length);
    }
  });
});

describe("ENEX import", () => {
  it("drops script-like elements with their content and neutralises dangerous links", () => {
    const { body, result } = convertEnml(
      "<en-note><div>a<script>alert(1)<div>x</div></script>b</div><style>p{}</style>" +
        '<iframe src="https://example.invalid"></iframe><object data="x"><param/></object><embed src="y"/>' +
        "<form><input/></form><head><title>t</title></head>" +
        '<div><a href="javascript:alert(1)" onclick="evil()">click</a></div>' +
        '<div><a href=" JaVa&#x09;Script:alert(1)">two</a></div>' +
        '<div><a href="data:text/html,hi">three</a></div>' +
        '<div><a href="vbscript:x">four</a></div>' +
        '<div><img src="javascript:alert(1)" alt="pic" onerror="evil()"/>' +
        '<img src="https://example.com/a b.png" alt="ok"/></div></en-note>',
    );
    expect(body).toBe("ab\nclick\ntwo\nthree\nfour\npic![ok](<https://example.com/a b.png>)\n");
    expect(result.report.lossy).toEqual({ "unknown-element": 7, "formatting-dropped": 5 });
  });

  it("never resolves entities from a DTD in the ENEX or the ENML", () => {
    const dtd =
      '<!DOCTYPE en-export [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;"><!ENTITY xxe SYSTEM "file:///etc/passwd">]>';
    const text =
      `<?xml version="1.0"?>${dtd}<en-export><note><title>&lol2;</title><content><![CDATA[` +
      '<!DOCTYPE en-note [<!ENTITY a "b">]><en-note><div>&lol2; &xxe; &a;</div></en-note>]]></content></note></en-export>';
    const result = run(text);
    expect(bodyOf(result.notes[0]!.text)).toBe("\\&lol2; \\&xxe; \\&a;\n");
    expect(parseNote(result.notes[0]!.text).metadata.known.title).toBe("&lol2;");
  });

  it("converts deeply nested ENML without overflowing the stack", () => {
    const { body } = convertEnml(
      `<en-note>${"<div>".repeat(20_000)}deep${"</div>".repeat(20_000)}</en-note>`,
    );
    expect(body).toBe("deep\n");
  });

  it("reads a huge attribute and ignores it", () => {
    const { body } = convertEnml(
      `<en-note><div title="${"y".repeat(2_000_000)}">ok</div></en-note>`,
    );
    expect(body).toBe("ok\n");
  });

  it("skips files that are not well-formed enough to read", () => {
    const cdataOpen =
      "<en-export><note><title>T</title><content><![CDATA[<en-note><div>hi</div><script>x</script></content></note></en-export>";
    const valid = enex("<en-note><div>x</div></en-note>");
    const result = enexImporter.convert(
      [
        file("a-cdata.enex", cdataOpen),
        file("b-truncated.enex", valid.slice(0, valid.indexOf("</note>"))),
        file("c-none.enex", "<html><body>no export</body></html>"),
        { path: "d-bad.enex", bytes: Uint8Array.from([0x3c, 0xff, 0x3e]) },
        file("e.txt", valid),
      ],
      context(),
    );
    expect(result.notes).toEqual([]);
    expect(result.report.skipped).toEqual([
      { path: "a-cdata.enex", reason: "invalid-xml" },
      { path: "b-truncated.enex", reason: "invalid-xml" },
      { path: "c-none.enex", reason: "invalid-xml" },
      { path: "d-bad.enex", reason: "invalid-utf8" },
      { path: "e.txt", reason: "unsupported-type" },
    ]);
  });

  it("escapes text so it reads back as text and keeps bracket words as labels", () => {
    const { body } = convertEnml(
      "<en-note><div># not a heading</div><div>1. not a list</div><div>- dash &lt;b&gt;</div>" +
        "<div>[urgent] call</div><div>see [[x]] and [a](b)</div><div>a*b_c`d~e\\f &amp;amp; |</div></en-note>",
    );
    expect(body).toBe(
      "\\# not a heading\n1\\. not a list\n\\- dash \\<b>\n[urgent] call\n" +
        "see \\[\\[x\\]\\] and \\[a\\](b)\n" +
        "a\\*b\\_c\\`d\\~e\\\\f \\&amp; |\n",
    );
  });

  it("writes lists, code, quotes, rules and flattened tables", () => {
    const { body, result } = convertEnml(
      '<en-note><ol><li>one</li><li>two<ul><li><en-todo checked="true"/>sub</li></ul></li></ol>' +
        "<pre>let a = 1;\n```\n  b</pre><blockquote><div>q1</div><div><br/></div><div>q2</div></blockquote><hr/>" +
        '<table><tr><td colspan="2">wide</td></tr><tr><td>a</td><td>b|c</td></tr></table>' +
        "<p>para <code>x`y</code></p></en-note>",
    );
    expect(body).toBe(
      "1. one\n2. two\n   - [x] sub\n\n" +
        "````\nlet a = 1;\n```\n  b\n````\n\n> q1\n>\n> q2\n\n***\n\nwide\na | b\\|c\n\n" +
        "para ``x`y``\n",
    );
    expect(result.report.lossy).toEqual({ "table-flattened": 1 });
  });

  it("keeps its own Postapad id, attaches unreferenced resources and counts missing media", () => {
    const data = encodeBase64(encodeUtf8("hello"));
    const ctx = context();
    const result = enexImporter.convert(
      [
        file(
          "n.enex",
          enex(
            '<en-note><div>x</div><en-media hash="00000000000000000000000000000000" type="image/png"/></en-note>',
            "<created>2026-02-30T00:00:00Z</created>" +
              '<note-attributes><application-data key="postapad-id">01jfd3q8zk7w2n5v9xgmrt4b99</application-data>' +
              '<application-data key="other">v</application-data></note-attributes>' +
              `<resource><data encoding="base64">${data}</data><mime>text/plain</mime></resource>`,
          ),
        ),
      ],
      ctx,
    );
    expect(ctx.used()).toBe(0);
    const note = result.notes[0]!;
    expect(note.id).toBe("01JFD3Q8ZK7W2N5V9XGMRT4B99");
    expect(note.attachments.map((a) => [a.name, a.sourcePath])).toEqual([
      ["attachment-1.txt", "n.enex#resource-1"],
    ]);
    expect(bodyOf(note.text)).toBe("x\n\n![[attachment-1.txt]]\n");
    expect(result.report.lossy).toEqual({
      "invalid-date": 1,
      "application-data": 1,
      "missing-attachment": 1,
      "unreferenced-attachment": 1,
    });
  });

  it("fuzz: random ENML never throws and never leaves a dropped element as markup", () => {
    const parts = [
      "<div>",
      "</div>",
      "<b>",
      "</b>",
      "<script>",
      "</script>",
      "<iframe>",
      "<style>",
      '<a href="javascript:x">',
      "</a>",
      "<en-todo/>",
      "<br/>",
      "<ul>",
      "<li>",
      "</li>",
      "</ul>",
      "<table>",
      "<tr>",
      "<td>",
      "&lt;script&gt;",
      "text",
      " ",
      "[",
      "]",
      "*",
      "<![CDATA[",
      "<!--",
      "&amp;",
      "<en-crypt>",
      "</en-crypt>",
      "<pre>",
      "`",
    ];
    const rnd = prng(1234);
    for (let k = 0; k < 300; k++) {
      let s = "<en-note>";
      const len = Math.floor(rnd() * 40);
      for (let i = 0; i < len; i++) s += parts[Math.floor(rnd() * parts.length)]!;
      const result = run(enex(`${s}</en-note>`));
      for (const n of result.notes) {
        expect(parseNote(n.text).metadata.state).toBe("valid");
        // Text inside a fenced code block is literal, never markup.
        const outsideFences = bodyOf(n.text).replace(/^[ \t>*+-]*```[\s\S]*?^[ \t>*+-]*```/gm, "");
        expect(outsideFences).not.toMatch(/(?<!\\)<(?:script|iframe|style)/i);
        expect(bodyOf(n.text)).not.toContain("javascript:");
      }
    }
  });

  it("fuzz: truncated ENEX never throws", () => {
    const text = enex(
      '<en-note><div>a <b>b</b></div><en-media hash="x"/></en-note>',
      "<tag>t</tag><resource><data>aGk=</data></resource>",
    );
    for (let cut = 0; cut <= text.length; cut++) {
      expect(() => run(text.slice(0, cut))).not.toThrow();
    }
  });
});

describe("ENEX export", () => {
  const note = (text: string, attachments: ExportNote["attachments"] = []): ExportNote => ({
    id: "01JFD3Q8ZK7W2N5V9XGMRT4C10" as Ulid,
    group: "",
    fileName: "x.md",
    text,
    attachments,
  });
  const head =
    "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4C10\ncreated: 2026-12-01T09:00:00+09:00\n" +
    "updated: 2026-12-01T09:00:00+09:00\npostapad: 1\n---\n";
  const exported = (n: ExportNote): string =>
    decodeUtf8(enexExporter.export([n], { now: NOW, offsetMinutes: 540 }).files[0]!.bytes)!;

  it("escapes every piece of note text and never writes an unsafe link", () => {
    const out = exported(
      note(
        `${head}Hi <script>alert(1)</script> & "q" ]]> end\n` +
          "[evil](javascript:alert(1)) [ok](https://example.com/?a=1&b=2)\n<iframe src=x></iframe>\n",
      ),
    );
    expect(out).toContain(
      "<div>Hi &lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;q&quot; ]]&gt; end</div>" +
        '<div>evil <a href="https://example.com/?a=1&amp;b=2">ok</a></div>' +
        "<div>&lt;iframe src=x&gt;&lt;/iframe&gt;</div>",
    );
    expect(out).not.toContain("javascript");
    expect(out.split("]]>")).toHaveLength(2);
  });

  it("writes embedded attachments as en-media with their MD5 and a resource", () => {
    const bytes = Uint8Array.from([1, 2, 3]);
    const out = exported(
      note(`${head}Look:\n\n![[pic.png]]\n![[gone.png]]\n`, [{ name: "pic.png", bytes }]),
    );
    expect(out).toContain(`<div><en-media hash="${md5Hex(bytes)}" type="image/png"/></div>`);
    expect(out).toContain("<div>![[gone.png]]</div>");
    expect(out).toContain(
      '<resource><data encoding="base64">AQID</data><mime>image/png</mime>' +
        "<resource-attributes><file-name>pic.png</file-name></resource-attributes></resource>",
    );
  });

  it("round-trips through the importer: id, title, topics, tasks, lists and attachments", () => {
    const bytes = encodeUtf8("pdf bytes");
    const text =
      "---\nid: 01JFD3Q8ZK7W2N5V9XGMRT4C10\ncreated: 2026-12-01T09:00:00+09:00\n" +
      "updated: 2026-12-02T09:00:00+09:00\ntopics: [work]\npostapad: 1\n---\n" +
      "# Plan\n- [x] done\n- one\n  - nested\n\n```\ncode <b>\n```\n![[doc.pdf]]\n";
    const files = enexExporter.export([note(text, [{ name: "doc.pdf", bytes }])], {
      now: NOW,
      offsetMinutes: 540,
    }).files;
    const ctx = context();
    const back = enexImporter.convert(
      files.map((f) => ({ path: f.path, bytes: f.bytes })),
      ctx,
    );
    expect(ctx.used()).toBe(0);
    const n = back.notes[0]!;
    expect(n.id).toBe("01JFD3Q8ZK7W2N5V9XGMRT4C10");
    const parsed = parseNote(n.text);
    expect(parsed.metadata.known.title).toBe("Plan");
    expect(parsed.metadata.known.topics).toEqual(["work"]);
    expect(parsed.metadata.known.created).toBe("2026-12-01T09:00:00+09:00");
    // The exported blank line is a `<div><br/></div>`: an empty-line block, which the join rule
    // (docs/IMPORT-EXPORT.md 6.2) separates from the spaced list and code block by blank lines.
    expect(bodyOf(n.text)).toBe(
      "# Plan\n\n- [x] done\n\n- one\n  - nested\n\n\n\n```\ncode <b>\n```\n\n![[doc.pdf]]\n",
    );
    expect(n.attachments.map((a) => [a.name, a.bytes])).toEqual([["doc.pdf", bytes]]);
  });
});
