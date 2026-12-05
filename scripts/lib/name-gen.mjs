// Seeded generator of file name requests for the differential fuzz (scripts/diff-fuzz.mjs):
// titles that probe sanitizing, the grapheme-cluster byte cut, NFC and case folding of collision
// keys, and the collision suffixes (FORMAT.md 5.3). Pure function of the seed.
import { caseSeed, makeRng } from "./diff-gen.mjs";

/**
 * Title fragments. Grapheme clusters are limited to sequences whose segmentation has not changed
 * since Unicode 11 (FORMAT.md 5.3 step 5), so ICU and the Rust segmenter must agree on them.
 */
const FRAGMENTS = [
  "a",
  "Plan",
  "note",
  "한글",
  "한", // conjoining jamo (NFD 한)
  "ᄀ각ᆨ", // old Hangul: L L V T T, one cluster
  "é",
  "ẹ́̂",
  "é",
  "😀",
  "👨‍👩‍👧",
  "👍🏽",
  "🇰🇷",
  "🇰🇷🇯🇵",
  "#️⃣",
  "❤️",
  "𠮷",
  "ß",
  "ẞ",
  "SS",
  "ı",
  "İ",
  "I",
  "ﬁ",
  "Σ",
  "ΌΣΟΣ",
  "K", // Kelvin sign
  "Å", // Angstrom sign (NFC: Å)
  "ǅ",
  "ŉ",
  "ΐ",
  " ",
  "  ",
  "\t",
  "\r\n",
  "\u0085",
  " ",
  " ",
  "　",
  "​",
  "‍",
  "﻿",
  ".",
  "..",
  "<",
  ">",
  ":",
  '"',
  "/",
  "\\",
  "|",
  "?",
  "*",
  "\u0000",
  "\u001f",
  "\u007f",
  "\u0084",
  "\u009f",
  "CON",
  "con",
  "Nul",
  "LPT9",
  "com1",
  "AUX.",
  "prn.txt",
  ".md",
  ".MD",
  " (2)",
];

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function title(r) {
  // Long titles cross the 100-byte cut; repeats put a cluster right on the boundary.
  const long = r.chance(0.4);
  const n = long ? 20 + r.int(60) : 1 + r.int(6);
  let s = "";
  if (long && r.chance(0.5)) s += "x".repeat(r.int(100));
  for (let i = 0; i < n; i++) s += r.pick(FRAGMENTS);
  return r.chance(0.2) ? s.normalize(r.pick(["NFD", "NFC", "NFKD"])) : s;
}

/** File name request `i` of run `seed` (a `debug batch` request with `cmd: "name"`). */
export function generateNameCase(seed, i) {
  const r = makeRng(caseSeed(seed, i) ^ 0x6e616d65);
  const t = title(r);
  let id = r.pick(["0", "1", "7"]);
  for (let k = 0; k < 25; k++) id += r.pick([...CROCKFORD]);
  const created = r.pick([
    undefined,
    "2026-12-05T13:20:00+09:00",
    "2024-02-29T00:00:00Z",
    "2023-02-29T00:00:00Z",
    "2026-13-01T00:00:00Z",
    "nope",
  ]);
  const strategy = r.pick(["title", "title-id", "date-title", "id"]);
  // `base` is resolved against existing names: variants of it (case, normalization, suffixes) and others.
  const base = t + r.pick([".md", ".md", ".MD", ""]);
  const variants = [
    base,
    base.toUpperCase(),
    base.toLowerCase(),
    base.normalize("NFD"),
    `${t} (2).md`,
    `${t} (3).MD`,
    `${t}.txt`,
    "other.md",
  ];
  const existing = variants.filter(() => r.chance(0.35));
  const own = r.chance(0.2) ? r.pick(variants) : undefined;
  const max = r.chance(0.7) ? 100 : 1 + r.int(16);
  return {
    index: i,
    name: { cmd: "name", title: t, max, strategy, id, created, name: base, existing, own },
  };
}
