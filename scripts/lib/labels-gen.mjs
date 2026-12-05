// Seeded generator of `.postapad/labels.json` texts and write lists for the differential fuzz
// (scripts/diff-fuzz.mjs). Pure function of the seed. The texts mix canonical and odd layouts,
// unknown members, bad names, duplicate keys and broken JSON; the write lists continue, drop,
// reorder, recolor and add entries.
import { caseSeed, makeRng, mutateText } from "./diff-gen.mjs";

/** Tokens for the mutation pass over labels.json texts. */
const JSON_TOKENS = [
  "{",
  "}",
  "[",
  "]",
  ",",
  ":",
  '"',
  "\\",
  "\\u",
  "\\ud800",
  "\\udc00",
  " ",
  "\n",
  "\r",
  "\r\n",
  "\t",
  "1",
  "-",
  "e",
  ".",
  "null",
  '"name"',
  '"slot": 1',
  "한",
  "😀",
  "﻿",
  "\u0000",
];

const NAMES = [
  "중요",
  "긴급",
  "idea",
  "a b",
  "Ünï",
  "\u1112\u116a\u11a8",
  "x",
  "😀",
  " pad",
  "a[b]",
  "",
];
const COLORS = ["red", "orange", "blue", "gray", "mauve", "pink", "teal", "yellow"];
const NAME_JSON = (r, n) => {
  const s = JSON.stringify(n);
  return r.chance(0.05)
    ? s.replace(/[^"\\]/u, (c) =>
        c.length === 1 ? "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0") : c,
      )
    : s;
};

function entryText(r, eol, indent) {
  const members = [];
  const name = r.chance(0.04) ? '"\\ud800x"' : NAME_JSON(r, r.pick(NAMES));
  members.push(["name", name]);
  if (r.chance(0.7)) members.push(["color", r.chance(0.1) ? "5" : JSON.stringify(r.pick(COLORS))]);
  if (r.chance(0.3))
    members.push(["slot", r.pick(["1", "2", "3", "9", "0", "10", "1.0", "2e0", '"3"', "null"])]);
  if (r.chance(0.2)) members.push(["note", r.pick(['"keep"', "[1, 2]", '{"a": 1}', "true"])]);
  if (r.chance(0.1)) members.push(["name", '"dup"']);
  if (r.chance(0.15)) members.reverse();
  if (r.chance(0.04) && members.length > 1) members.splice(1, 0, ["name", '"dup"']);
  const sp = r.pick(['"', '" ', '"', '"']);
  const colon = r.pick([": ", ":", " : "]);
  const multi = r.chance(0.25);
  const body = members
    .map(([k, v]) => `${JSON.stringify(k)}${colon}${v}`)
    .join(multi ? `,${eol}${indent}  ` : r.pick([", ", ","]));
  void sp;
  return multi
    ? `{${eol}${indent}  ${body}${eol}${indent}}`
    : r.chance(0.5)
      ? `{ ${body} }`
      : `{${body}}`;
}

/** A labels.json text and the write lists to try on it. */
export function generateLabelsCase(seed, i) {
  const r = makeRng(caseSeed(seed, i) ^ 0x1abe15);
  const eol = r.weighted([
    ["\n", 6],
    ["\r\n", 2],
    ["\r", 1],
  ]);
  const n = r.weighted([
    [0, 2],
    [1, 3],
    [2, 3],
    [3, 3],
    [5, 1],
    [11, 1],
  ]);
  const indent = r.pick(["", "  ", "\t"]);
  const entries = Array.from({ length: n }, () => entryText(r, eol, indent + "  "));
  const compact = r.chance(0.3);
  const itemSep = compact ? r.pick([",", ", "]) : `,${eol}${indent}  `;
  let arr;
  if (n === 0) arr = r.pick(["[]", `[${eol}${indent}]`, "[ ]"]);
  else if (compact) arr = `[${entries.join(itemSep)}]`;
  else arr = `[${eol}${indent}  ${entries.join(itemSep)}${eol}${indent}]`;
  const version = r.weighted([
    ["1", 20],
    ["2", 1],
    ["1.0", 1],
    ['"1"', 1],
    ["0", 1],
    ["1e0", 1],
    ["null", 1],
  ]);
  const unknownTop = r.chance(0.3) ? `${r.pick([", ", ","])}"extra": {"a": [1, 2]}` : "";
  const labelsFirst = r.chance(0.1);
  const top = labelsFirst
    ? `"labels": ${arr}, "version": ${version}${unknownTop}`
    : `"version": ${version},${r.pick([" ", eol + indent])}"labels": ${arr}${unknownTop}`;
  let text = `{${eol}${indent}${top}${eol}}${r.chance(0.7) ? eol : ""}`;
  if (r.chance(0.1)) text = "\uFEFF" + text;
  const roll = r.next();
  if (roll < 0.03) text = [...text].slice(0, r.int([...text].length + 1)).join("");
  else if (roll < 0.05) text = `[${text}]`;
  else if (roll < 0.07) text = text.replace('"labels"', '"labels": [], "labels"');
  else if (roll < 0.08) text = "";
  else if (roll < 0.3) text = mutateText(r, text, JSON_TOKENS);

  const writes = [];
  const labelOf = (from) => ({
    name: r.pick(NAMES.slice(0, 8)),
    color: r.chance(0.7) ? r.pick(COLORS) : null,
    slot: r.chance(0.3) ? 1 + r.int(9) : null,
    ...(from === undefined ? {} : { from }),
  });
  const cont = (k) => ({ from: k, keep: true });
  for (let w = 0; w < 4; w++) {
    const list = [];
    const order = Array.from({ length: n }, (_, k) => k);
    if (w === 2) order.reverse();
    for (const k of order) {
      if (w === 1 && r.chance(0.4)) continue; // drop
      list.push(w === 0 ? cont(k) : r.chance(0.5) ? cont(k) : labelOf(k));
    }
    if (w >= 1)
      for (let a = r.int(3); a > 0; a--) list.splice(r.int(list.length + 1), 0, labelOf());
    writes.push(list);
  }
  return { index: i, text, writes };
}
