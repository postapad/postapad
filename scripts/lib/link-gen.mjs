// Seeded generator of link writing requests for the differential fuzz (`cmd: "link"`): the id
// link, the quote and the openable check (FORMAT.md 6.3.2, 6.3.3, 6.3.6).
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
    },
  };
}
