// Seeded generator of link writing requests for the differential fuzz (`cmd: "link"`): the id
// link, the quote, the openable check and the embed (FORMAT.md 6.3.2, 6.3.3, 6.3.6, 6.4).
import { caseSeed, makeRng } from "./diff-gen.mjs";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const FRAGMENTS = [
  "a",
  "plan",
  "Shopping ideas",
  "한글",
  "😀",
  "é",
  " ",
  "  ",
  "\t",
  "\\",
  "\\\\",
  "[",
  "]",
  "]]",
  "[[",
  "`",
  "<",
  ">",
  "|",
  "#",
  "\\|",
  "\n",
  "\r\n",
  "\r",
  "\u0085",
  " ",
  " ",
  " ",
  "　",
  "﻿",
  "*x*",
  "~",
];

const URLS = [
  "https://example.com/a",
  "HTTP://EXAMPLE.COM",
  "mailto:me@example.com",
  "MAILTO:x",
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "data:text/html,hi",
  "file:///etc/hosts",
  "https:example.com",
  "//example.com",
  "other.md",
  "#heading",
  " https://example.com",
  "https://example.com/\tx",
  "https://example.com/\u0085",
  "https://example.com/\u007f",
  "https://한글.example/경로",
  "",
];

function pieces(r, max) {
  let s = "";
  for (let n = r.int(max + 1); n > 0; n--) s += r.pick(FRAGMENTS);
  return s;
}

/** Link request `i` of run `seed`; the request is `.name` so the runner treats it as a single request. */
export function generateLinkCase(seed, i) {
  const r = makeRng(caseSeed(seed, i) ^ 0x6c696e6b);
  let id = r.pick(["0", "1", "7"]);
  const alphabet = r.chance(0.5) ? CROCKFORD : CROCKFORD.toLowerCase();
  for (let k = 0; k < 25; k++) id += r.pick([...alphabet]);
  if (r.chance(0.1))
    id = r.pick(["", "8" + id.slice(1), id.slice(1), id + "0", "01JFD3Q8ZK7W2N5V9XGMRT4B6U"]);
  const text = r.chance(0.8) ? pieces(r, 6) : "";
  return {
    index: i,
    name: {
      cmd: "link",
      id,
      text: r.chance(0.15) ? undefined : text,
      anchor: r.chance(0.5) ? undefined : pieces(r, 4),
      table: r.chance(0.3),
      title: r.chance(0.2) ? undefined : pieces(r, 4),
      quoted: pieces(r, 8),
      eol: r.pick(["\n", "\r\n", "\r"]),
      url: r.pick(URLS),
      embedName: pieces(r, 5),
    },
  };
}

const IDS = [
  "01JFD3Q8ZK7W2N5V9XGMRT4B6C",
  "01JFD3Q8ZK7W2N5V9XGMRT4B6D",
  "7ZZZZZZZZZZZZZZZZZZZZZZZZZ",
];
const TITLES = ["Alpha", "alpha ", "ALPHA", "Beta", "한글", "é", "é", "", "😀", "ǅ", "ß", "SS"];
const KEYS = ["a", "b", "c", "d", "\u{1F600}", "～", "x/y.md", "B", "é"];

/** Backlink index request `i` of run `seed`: a few notes with links among them (FORMAT.md 6.3.4-6.3.5). */
export function generateBacklinksCase(seed, i) {
  const r = makeRng(caseSeed(seed, i) ^ 0x626c6b73);
  const target = () => {
    if (r.chance(0.5)) {
      const id = r.pick(IDS);
      return { kind: "id", id: r.chance(0.5) ? id : id.toLowerCase() };
    }
    return { kind: "title", title: r.pick(TITLES) };
  };
  const linkText = () => {
    const t = target();
    const inside = t.kind === "id" ? t.id : r.pick(["", " ", "\t"]) + t.title + r.pick(["", " "]);
    const tail = r.chance(0.3) ? "|" + pieces(r, 2) : r.chance(0.2) ? "#" + pieces(r, 2) : "";
    return "[[" + inside + tail + "]]";
  };
  const keys = [...KEYS].sort(() => r.int(3) - 1).slice(0, 2 + r.int(4));
  const notes = keys.map((key) => {
    let body = "";
    for (let n = r.int(5); n > 0; n--) body += pieces(r, 2) + linkText() + r.pick(["", " ", "\n"]);
    return {
      key,
      id: r.chance(0.15) ? null : r.pick(IDS),
      title: r.pick(TITLES),
      trashed: r.chance(0.25),
      body,
    };
  });
  const targets = Array.from({ length: 4 }, target);
  return { index: i, name: { cmd: "backlinks", notes, targets } };
}
