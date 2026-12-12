// Seeded, structure-aware generator of note texts and edit operations for the differential fuzz
// (scripts/diff-fuzz.mjs). Everything is a pure function of the seed: `generateCase(seed, i)`
// returns the same case on every machine. About 60% of cases have a frontmatter block that is
// valid or close to valid; the rest probe the edges (no block, unclosed, odd delimiters).

/** Labels defined for every fuzz case (NFC; the NFD form is generated in the text). */
export const LABEL_SET = ["중요", "긴급", "idea", "todo", "Ünï"];

/** mulberry32 seeded PRNG. */
export function makeRng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(next() * n);
  const chance = (p) => next() < p;
  const pick = (arr) => arr[int(arr.length)];
  const weighted = (pairs) => {
    let total = 0;
    for (const [, w] of pairs) total += w;
    let r = next() * total;
    for (const [v, w] of pairs) {
      r -= w;
      if (r < 0) return v;
    }
    return pairs[pairs.length - 1][0];
  };
  return { next, int, chance, pick, weighted };
}

/** Sub-seed of case `i` of run `seed`. */
export function caseSeed(seed, i) {
  let h = (seed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_FIRST = "01234567";

function ulid(r) {
  let s = r.pick([...ULID_FIRST]);
  for (let i = 0; i < 25; i++) s += r.pick([...CROCKFORD]);
  return s;
}

function dateTime(r) {
  const p = (n, w = 2) => String(n).padStart(w, "0");
  const base = `${2020 + r.int(7)}-${p(1 + r.int(12))}-${p(1 + r.int(28))}T${p(r.int(24))}:${p(r.int(60))}:${p(r.int(60))}`;
  return (
    base +
    r.weighted([
      ["Z", 4],
      ["+09:00", 3],
      ["-05:30", 1],
      [".123Z", 1],
      ["", 1],
    ])
  );
}

const KOREAN = ["한글", "메모", "오늘 할 일", "장보기 목록", "회의록", "각", "똠방각하", "뷁"];
const WORDS = [
  "alpha",
  "Beta",
  "note",
  "list",
  "todo",
  "x",
  "a-b",
  "Ünïcode",
  "naïve",
  "tab\there",
  "1.",
  "-",
  "*",
  "#",
];

/** Korean text, optionally decomposed (NFD) so normalization paths are exercised. */
function korean(r) {
  const s = r.pick(KOREAN);
  return r.chance(0.35) ? s.normalize("NFD") : s;
}

function word(r) {
  const k = r.int(10);
  if (k < 3) return korean(r);
  if (k === 3) return r.pick(["😀", "👨‍👩‍👧", "é", "e\u0301", "𠮷", "\u200b", "\u00a0", "ｆｕｌｌ"]);
  return r.pick(WORDS);
}

/** Names generated notes list as note-local labels (`labels`, FORMAT.md 3.3, 6.2) besides LABEL_SET. */
const LOCAL_NAMES = ["draft", "로컬"];

function label(r) {
  let n = r.chance(0.2) ? r.pick(LOCAL_NAMES) : r.pick(LABEL_SET);
  if (r.chance(0.25)) n = n.normalize("NFD");
  if (r.chance(0.1)) n = n.toUpperCase();
  return `[${n}]`;
}

/** A scalar for a title-like frontmatter value, with quoting edge cases. */
function scalar(r) {
  const base = r.pick([
    "Weekend trip",
    korean(r),
    "a: b",
    "a #b",
    "#hash",
    "- dash",
    "key: value: more",
    "it's",
    'say "hi"',
    "  padded  ",
    "",
    "null",
    "~",
    "true",
    "yes",
    "No",
    "123",
    "1e3",
    "0x1F",
    "[x]",
    "{a: b}",
    "*star",
    "&anchor",
    "!tag",
    "%dir",
    "@at",
    "`tick",
    "? q",
    "line\\nbreak",
    "😀 emoji",
    "tab\tinside",
    "trailing colon:",
    "---",
    "a\u0301",
  ]);
  switch (
    r.weighted([
      ["plain", 4],
      ["single", 2],
      ["double", 2],
      ["escapes", 1],
      ["comment", 1],
    ])
  ) {
    case "single":
      return `'${base.replace(/'/g, "''")}'`;
    case "double":
      return `"${base.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    case "escapes":
      return `"${r.pick(["\\u00e9", "\\n", "\\t", "\\x41", "\\\\", "\\/", "\\ud83d\\ude00", "\\q", "\\U0001F600"])}${base.replace(/["\\]/g, "")}"`;
    case "comment":
      return `${base} # comment`;
    default:
      return base;
  }
}

function bool(r) {
  return r.pick([
    "true",
    "false",
    "True",
    "FALSE",
    "yes",
    "no",
    "on",
    "off",
    "1",
    "0",
    "~",
    '"true"',
    "null",
    "",
  ]);
}

/** A `labels` value: local names, vault names and entries that define no label. */
function localLabels(r) {
  const el = () =>
    r.pick([
      ...LOCAL_NAMES,
      "중요",
      "idea",
      "Draft",
      "로컬".normalize("NFD"),
      '" pad"',
      '""',
      '"a]b"',
      "3",
      "a,b",
    ]);
  return topics(r, el);
}

function topics(r, custom) {
  const el =
    custom ??
    (() =>
      r.pick([
        "home",
        "work",
        korean(r),
        "a b",
        "A",
        "a,b",
        "'q'",
        '"d q"',
        "x: y",
        "#t",
        "Home",
        "home ",
        "한 글",
      ]));
  const n = r.int(4);
  const items = Array.from({ length: n }, el);
  switch (
    r.weighted([
      ["flow", 4],
      ["block", 3],
      ["scalar", 1],
      ["empty", 1],
      ["multi", 1],
    ])
  ) {
    case "block":
      return { rest: "", more: items.map((x) => `  - ${x}`) };
    case "scalar":
      return { rest: ` ${el()}`, more: [] };
    case "empty":
      return { rest: " []", more: [] };
    case "multi":
      return { rest: " [", more: items.map((x) => `  ${x},`).concat(["]"]) };
    default:
      return { rest: ` [${items.join(r.pick([", ", ",", " , "]))}]`, more: [] };
  }
}

/** Lines (without line endings) of one frontmatter key, or null. */
function keyLines(r, key) {
  const sp = r.weighted([
    [" ", 60],
    ["  ", 2],
    ["", 1],
    ["\t", 1],
  ]);
  const eol = r.chance(0.08) ? r.pick([" # c", "  #c", " #"]) : "";
  switch (key) {
    case "id":
      return [
        `id:${sp}${r.weighted([
          [ulid(r), 8],
          [ulid(r).toLowerCase(), 2],
          [ulid(r).slice(1), 1],
          [`"${ulid(r)}"`, 1],
          ["", 1],
          ["U" + ulid(r).slice(1), 1],
        ])}${eol}`,
      ];
    case "created":
    case "updated":
      return [
        `${key}:${sp}${r.weighted([
          [dateTime(r), 8],
          ["2024-02-30T10:00:00Z", 1],
          ["2024-01-01", 1],
          [`"${dateTime(r)}"`, 1],
          ["now", 1],
          ["2024-01-01 10:00:00Z", 1],
        ])}${eol}`,
      ];
    case "title":
      return [`title:${sp}${scalar(r)}`];
    case "topics": {
      const t = topics(r);
      return [`topics:${t.rest}`, ...t.more];
    }
    case "labels": {
      const t = localLabels(r);
      return [`labels:${t.rest}`, ...t.more];
    }
    case "start":
    case "due":
      return [`${key}:${sp}${r.pick(DATE_VALUES)}${eol}`];
    case "color":
      return [
        `color:${sp}${r.pick(["yellow", "red", "blue", "green", "pink", "purple", "orange", "teal", "gray", "Red", "zzz", '"red"', "1"])}${eol}`,
      ];
    case "shape":
      return [
        `shape:${sp}${r.pick(["rect", "circle", "square", "pill", "weird", '"circle"', "3"])}${eol}`,
      ];
    case "code":
      return [
        `code:${sp}${r.pick(["true", "false", "ts", "python", "c++", "'js'", "yes", "1", "~", "a b"])}${eol}`,
      ];
    case "pinned":
    case "archived":
    case "overview":
      return [`${key}:${sp}${bool(r)}${eol}`];
    case "source":
      return [
        `source:${sp}${r.pick(["x.txt", "한글.md", '"a b.md"', "a: b", "", "~", "http://x/y#z"])}${eol}`,
      ];
    case "ai-chat":
      return [
        `ai-chat:${sp}${r.weighted([
          [ulid(r), 6],
          [ulid(r).toLowerCase(), 2],
          ["01234567890123456789012345", 1],
          [`"${ulid(r)}"`, 1],
          [`'${ulid(r)}'`, 1],
          [ulid(r).slice(1), 1],
          ["8" + ulid(r).slice(1), 1],
          ["chat-42", 1],
          [`[${ulid(r)}]`, 1],
          ["", 1],
        ])}${eol}`,
      ];
    case "postapad":
      return [
        `postapad:${sp}${r.weighted([
          ["1", 10],
          ["2", 2],
          ["0", 1],
          ["01", 1],
          ["1.0", 1],
          ['"1"', 1],
          ["-1", 1],
          ["99999999999999999999", 1],
          ["1e0", 1],
          ["one", 1],
        ])}${eol}`,
      ];
    default:
      return null;
  }
}

const KNOWN_KEYS = [
  "id",
  "created",
  "updated",
  "title",
  "topics",
  "labels",
  "start",
  "due",
  "color",
  "shape",
  "code",
  "pinned",
  "archived",
  "overview",
  "source",
  "ai-chat",
  "postapad",
];

/** Written `start` / `due` values: valid, invalid and look-alikes. */
const DATE_VALUES = [
  "2026-12-10",
  "2026-12-10",
  '"2026-12-10"',
  "'2026-12-07'",
  "2026-12-11T17:00:00Z",
  "2026-12-11T17:00:00+09:00",
  "2026-12-11T17:00:00.5-05:00",
  "2026-02-30",
  "2027-02-29",
  "2026-12-05 17:00:00",
  "2026-12-05T17:00",
  "2026-1-5",
  "20261210",
  "[2026-12-07]",
  "now",
  "",
  "~",
];

/** Date marks and stamps that a dated line can end in: valid, not real, odd spacing, look-alikes. */
const DATE_TIMES = [
  "2026-12-10",
  "2026-12-11T17:00:00+09:00",
  "2026-12-12T09:30:00Z",
  "2026-12-13T09:30:00.25-05:00",
  "2026-02-30",
  "2026-12-05T17:00",
  "2026-12-05T25:00:00Z",
  "2026-12-1",
];

function unknownKey(r) {
  const k = r.pick([
    "x-foo",
    "custom",
    "한글키",
    "Title",
    "TITLE",
    "tags",
    "aliases",
    "x_y",
    "a.b",
    "'quoted'",
    '"dq"',
    "0",
    "- x",
  ]);
  switch (r.int(10)) {
    case 0:
      return [`${k}:`, "  nested: 1", "  other:", "    - a"];
    case 1:
      return [`${k}: |`, "  literal", "  block"];
    case 2:
      return [`${k}: >-`, "  folded", "  text"];
    case 3:
      return [`${k}: [a, b]`];
    case 4:
      return [`${k}: &a !!str v`];
    default:
      return [`${k}: ${scalar(r)}`];
  }
}

/** Frontmatter body lines and flags. */
function frontmatterLines(r) {
  const lines = [];
  const present = new Set();
  const n = r.int(9);
  for (let i = 0; i < n; i++) {
    if (r.chance(0.2)) {
      lines.push(...unknownKey(r));
    } else {
      const key = r.pick(KNOWN_KEYS);
      if (present.has(key) && !r.chance(0.15)) continue;
      present.add(key);
      const kl = keyLines(r, key);
      if (kl) lines.push(...kl);
    }
    if (r.chance(0.07)) lines.push(r.pick(["# comment", "", "   ", "\t# tab comment"]));
  }
  if (r.chance(0.05))
    lines.push(
      r.pick([
        "not a mapping line",
        "  indented: oops",
        "key: [unclosed",
        'key: "unclosed',
        "- a",
        ": novalue",
        "a: b: c",
        "\ta: b",
        "key:\tvalue",
      ]),
    );
  return lines;
}

/** One body line (no line ending). `st` carries fence state across lines. */
function bodyLine(r, st) {
  if (st.fence) {
    if (r.chance(0.3)) {
      const f = st.fence;
      st.fence = null;
      return (r.chance(0.1) ? "  " : "") + f.ch.repeat(f.len + (r.chance(0.15) ? 1 : 0));
    }
    return r.pick([
      `- [ ] in code ${label(r)}`,
      label(r),
      "code line",
      "~~" + label(r) + "~~",
      "---",
      "한글 코드",
    ]);
  }
  const k = r.weighted([
    ["text", 14],
    ["heading", 4],
    ["check", 9],
    ["label", 7],
    ["fence", 4],
    ["blank", 6],
    ["quote", 3],
    ["rule", 2],
    ["strike", 4],
    ["link", 3],
    ["inline", 3],
    ["indent", 2],
    ["table", 1],
    ["def", 1],
    ["html", 1],
    ["setext", 1],
    ["tilde", 2],
    ["linky", 6],
    ["dated", 8],
  ]);
  const words = (m) =>
    Array.from({ length: 1 + r.int(m) }, () => word(r)).join(r.pick([" ", " ", "  "]));
  const marker = () => r.pick(["-", "*", "+", "1.", "2)", "10."]);
  const check = () =>
    `${marker()} [${r.pick([" ", " ", "x", "X", "-", "  ", "", "xx"])}] ${r.chance(0.7) ? words(3) : label(r)}`;
  switch (k) {
    case "dated": {
      const base = r.weighted([
        [() => check(), 5],
        [() => words(3), 3],
        [() => `${words(2)} ${label(r)}`, 2],
        [() => `~~${label(r)}~~ ${words(1)}`, 1],
        [() => `${"#".repeat(1 + r.int(3))} ${words(2)}`, 1],
        [() => `> ${words(2)}`, 1],
        [() => `\`${words(1)}\` ${words(1)}`, 1],
        [() => `| ${words(1)} |`, 1],
        [() => `- [x] ${words(2)} ~~${label(r)}~~`, 1],
      ])();
      const sign = () => r.pick(["📅", "📅", "🛫", "📅️", "🛫️"]);
      const gap = () => r.pick([" ", " ", " ", "  ", "	", ""]);
      const mark = () => `${gap()}${sign()}${r.pick([" ", " ", "	", ""])}${r.pick(DATE_TIMES)}`;
      const stamp = () =>
        ` ✅ ${r.pick(["2026-12-05T14:02:11+09:00", "2026-12-05", "2026-12-04T"])}`;
      let out = base;
      for (let n = r.int(4); n > 0; n--) out += mark();
      if (r.chance(0.3)) out += stamp();
      if (r.chance(0.15)) out += mark();
      return out + r.pick(["", "", "", " ", "  ", " \\", "\\", " text", "`"]);
    }
    case "heading":
      return `${"#".repeat(1 + r.int(7))}${r.chance(0.9) ? " " : ""}${words(3)}${r.chance(0.1) ? " ##" : ""}`;
    case "check":
      return `${" ".repeat(r.int(5))}${r.chance(0.2) ? "> " : ""}${check()}`;
    case "label":
      return `${words(2)} ${label(r)} ${r.chance(0.5) ? label(r) : words(2)}`;
    case "fence": {
      const ch = r.pick(["`", "`", "~"]);
      const len = 3 + r.int(2);
      st.fence = r.chance(0.85) ? { ch, len } : null;
      return `${" ".repeat(r.int(4))}${ch.repeat(len)}${r.pick(["", "js", " ts", "한글", " a`b"])}`;
    }
    case "linky": {
      const id = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
      const site = () => r.pick(["https://example.com/a", "www.example.com", "http://a.b/c_d"]);
      const piece = () =>
        r.pick([
          `[[${word(r)}]]`,
          `[[${id}]]`,
          `[[${id.toLowerCase()}#${word(r)}|${words(2)}]]`,
          `[[ ${word(r)} | ${words(2)} ]]`,
          `[[${word(r)}\\|${word(r)}]]`,
          `[[a\\]b|c\\[d]]`,
          `[[${word(r)}`,
          "[[]]",
          "[[ ]]",
          "[[[x]]]",
          `![[${word(r)}]]`,
          `\n![[ ${words(2)}.txt ]]\n`,
          `\n  ![[a\\[1\\]#b|c.txt]] \t\n`,
          `\\![[${word(r)}]]`,
          `\n![[${id}|${words(2)}]]\n`,
          `\n  ![[${id.toLowerCase()}#${word(r)}]]  \n`,
          `- ![[${id}]]`,
          `> ![[${id}|q]]`,
          `\n- item\n![[${id}]]\n`,
          `\n![[${id}]]\n---\n`,
          `\n![[${id} \\#2.txt]]\n`,
          `| ![[${id}\\|c]] |`,
          "![[]]",
          "![[[x]]]",
          `- ![[${word(r)}]]`,
          `[${words(2)}](${site()})`,
          `[${words(2)}](<${site()}> "t")`,
          `![${word(r)}](${site()})`,
          "[a [b](u1)](u2)",
          `[a](${"(".repeat(r.int(40))}x)`,
          `<${site()}>`,
          "<me@example.com>",
          `<a@${"b".repeat(r.pick([1, 63, 64]))}.com>`,
          "<x:y>",
          site(),
          `(${site()})`,
          `${site()}).`,
          `${site()}&amp;&amp;?`,
          "(www.",
          "www.a.b._/",
          "https://a_b.c",
          `\`[[${word(r)}]]\``,
          `\\[[${word(r)}]]`,
          `~~[[${word(r)}]]~~`,
          `[${word(r)}]: ${site()}`,
        ]);
      const body = Array.from({ length: 1 + r.int(4) }, piece).join(r.pick([" ", " ", "", "\\|"]));
      return r.pick([
        body,
        `> ${body}`,
        `- ${body}`,
        `# ${body}`,
        `> [[${id}|${words(2)}]]`,
        `>> [[${word(r)}]]  `,
        `| ${body} | x |`,
        `   ${body}`,
      ]);
    }
    case "tilde":
      return r.pick([
        `~~${words(2)}~~`,
        `~~~ ${words(1)}`,
        `~~~${label(r)}~~~`,
        `a ~ b ~~ c`,
        `~~${label(r)}`,
        `${label(r)}~~`,
        `~~ ${label(r)} ~~`,
        `~${label(r)}~`,
      ]);
    case "blank":
      return r.pick(["", "", "   ", "\t"]);
    case "quote":
      return `${"> ".repeat(1 + r.int(2))}${r.chance(0.5) ? check() : words(3)}`;
    case "rule":
      return r.pick(["---", "***", "___", "- - -", "---  ", "----"]);
    case "strike":
      return r.pick([
        `~~${label(r)}~~`,
        `~~${words(2)} ${label(r)}~~`,
        `~~${label(r)}`,
        `${label(r)}~~`,
        `~~a~~ ${label(r)} ~~b~~`,
        `~~${label(r)}~~~`,
        `~~~~${label(r)}~~~~`,
        `~~[~~${r.pick(LABEL_SET)}~~]~~`,
        // Flanking (GFM): a letter or punctuation right outside the runs.
        `~~${label(r)}~~한`,
        `가~~${label(r)}~~`,
        `(~~${label(r)}~~)`,
        `「~~${label(r)}~~」`,
        `~~${label(r)}~~.x`,
        `a~~${label(r)}~~b`,
      ]);
    case "link":
      return r.pick([
        `[${r.pick(LABEL_SET)}](http://x)`,
        `[${r.pick(LABEL_SET)}][ref]`,
        `![${r.pick(LABEL_SET)}](i.png)`,
        `[${r.pick(LABEL_SET)}][]`,
        `<http://a/${label(r)}>`,
        `[a ${label(r)}](u)`,
        `\\${label(r)}`,
        `[[${r.pick(LABEL_SET)}]]`,
      ]);
    case "inline":
      return r.pick([
        `\`${label(r)}\``,
        `\`\`a \` ${label(r)}\`\``,
        `\`unclosed ${label(r)}`,
        `${label(r)} \`code\``,
        `\`- [ ] x\``,
      ]);
    case "indent":
      return `    ${r.chance(0.5) ? check() : label(r)}`;
    case "table":
      // Header-like rows and delimiter rows with different cell counts and indentation (GFM table extent).
      return r.pick([
        `| ${label(r)} | - [ ] x |`,
        `| ${label(r)} | - [ ] x |`,
        `| ${label(r)} |`,
        `${label(r)} | b`,
        "| --- | --- |",
        "| - | - |",
        "|:-|-:|",
        "--- | ---",
        "| --- |",
        ":--",
        "   | --- | --- |",
        "\t| --- | --- |",
        "    | --- | --- |",
        "> | --- | --- |",
        `> | ${label(r)} | x |`,
      ]);
    case "def":
      return `[${r.pick(LABEL_SET)}]: http://example.com`;
    case "html":
      return r.pick(["<!-- ", "-->", `<!-- ${label(r)} -->`, "<div>", "</div>"]);
    case "setext":
      return r.pick(["===", "---", "-- ", "="]);
    default:
      return words(6);
  }
}

function bodyText(r, eolFor) {
  const st = { fence: null };
  const n = r.weighted([
    [0, 3],
    [1, 4],
    [3, 6],
    [8, 6],
    [20, 2],
  ]);
  let out = "";
  for (let i = 0; i < n; i++) {
    out += bodyLine(r, st);
    if (i < n - 1 || r.chance(0.7)) out += eolFor();
  }
  return out;
}

function makeEolFor(r) {
  const style = r.weighted([
    ["lf", 50],
    ["crlf", 28],
    ["cr", 4],
    ["mixed", 18],
  ]);
  if (style === "lf") return () => "\n";
  if (style === "crlf") return () => "\r\n";
  if (style === "cr") return () => "\r";
  return () => r.pick(["\n", "\r\n", "\r", "\n", "\r\n"]);
}

/** A whole note text. */
export function generateText(r) {
  const eolFor = makeEolFor(r);
  let text = r.chance(0.12) ? "\uFEFF" : "";
  const kind = r.weighted([
    ["valid", 72],
    ["none", 9],
    ["unclosed", 4],
    ["weird", 6],
    ["empty", 3],
    ["lateblock", 2],
    ["tiny", 4],
  ]);
  if (kind === "tiny") {
    return (
      text +
      r.pick([
        "",
        "---",
        "---\n",
        "---\n---",
        "---\r\n---\r\n",
        "\n",
        "\r",
        "- [ ]",
        "[idea]",
        "~~[idea]~~",
        "```",
        "---\n---\n---\n",
        "--- \n---\t\n",
      ])
    );
  }
  if (kind === "empty") return text;
  const delim = () =>
    r.weighted([
      ["---", 40],
      ["--- ", 2],
      ["---\t", 1],
      ["----", 1],
      [" ---", 1],
      ["...", 1],
    ]);
  const open = kind === "weird" ? delim() : "---";
  if (kind === "none") {
    // Only body text, sometimes starting with something that looks like a block.
    if (r.chance(0.3)) text += r.pick(["---", "--", "- - -"]) + eolFor();
    return text + bodyText(r, eolFor);
  }
  if (kind === "lateblock") text += bodyLine(r, { fence: null }) + eolFor();
  text += open + eolFor();
  const fm = frontmatterLines(r);
  for (const l of fm) text += l + eolFor();
  if (kind !== "unclosed") {
    text += (kind === "weird" ? delim() : "---") + (r.chance(0.9) ? eolFor() : "");
  }
  return text + bodyText(r, eolFor);
}

function listCount(text) {
  return (text.match(/\[/g) ?? []).length;
}

/** Fragments of written strings that probe the quoting rules of FORMAT.md 3.4. */
const QUOTE_FRAGMENTS = [
  "a",
  "plan",
  "한글",
  " ",
  ": ",
  ":",
  " #",
  "#",
  "-",
  "- ",
  "?",
  ",",
  "[",
  "}",
  "'",
  '"',
  "\\",
  "`",
  "%",
  "@",
  "&",
  "*",
  "!",
  "|",
  ">",
  "\t",
  "\n",
  "\r",
  "\u0085",
  " ",
  " ",
  " ",
  "　",
  "﻿",
  "￾",
  "￿",
  "\u007f",
  "\u009f",
  "\u001b",
  "\u0000",
  "\u0008",
  "\u000c",
  "​",
  "😀",
  "é",
  "0",
  "1",
  "12",
  "_",
  ".",
  "e3",
  "0x",
  "0o",
  "0b",
  "1:2",
  "12:30",
  ".inf",
  ".NaN",
  "+",
  "y",
  "N",
  "on",
  "Off",
  "null",
  "~",
  "<<",
  "=",
  "2026-12-05",
  "T10:00:00",
  " 1:02:03",
  "Z",
  "+09:00",
];

/** A string built from quoting-rule fragments, or one of them alone. */
function quotedValue(r) {
  const n = r.weighted([
    [1, 4],
    [2, 3],
    [3, 2],
    [5, 1],
  ]);
  let s = "";
  for (let i = 0; i < n; i++) s += r.pick(QUOTE_FRAGMENTS);
  return s;
}

function opValue(r, key) {
  if (r.chance(0.25) && ["title", "source", "code"].includes(key)) return quotedValue(r);
  if (r.chance(0.25) && (key === "topics" || key === "labels"))
    return Array.from({ length: 1 + r.int(3) }, () => quotedValue(r));
  switch (key) {
    case "id":
      return r.chance(0.7) ? ulid(r) : r.pick(["bad", "", null]);
    case "created":
    case "updated":
      return r.chance(0.8) ? dateTime(r) : r.pick(["nope", "", null]);
    case "title":
      return r.pick([
        korean(r),
        "a: b",
        "#x",
        "'q'",
        '"d"',
        " lead",
        "trail ",
        "",
        null,
        "multi\nline",
        "tab\t",
        "null",
        "123",
        "true",
        "é",
        "- x",
        "😀",
      ]);
    case "topics":
      return r.pick([
        ["a", "b c"],
        [],
        ["Home", "home"],
        ["x,y", "한글"],
        ["", " "],
        null,
        ["a: b", "#c", "'d'"],
        "str",
      ]);
    case "labels":
      return r.pick([
        ["draft", "로컬"],
        [],
        ["draft", "draft", "Draft"],
        ["a,b", "중요"],
        ["", " pad", "a]b"],
        null,
        "str",
      ]);
    case "start":
    case "due":
      return r.chance(0.8) ? r.pick(DATE_VALUES) : r.pick([null, 3, true]);
    case "color":
      return r.pick(["red", "yellow", "nope", "", null, 3]);
    case "shape":
      return r.pick(["circle", "rect", "x", null]);
    case "code":
      return r.pick([true, false, "ts", "c++", "", null, "a b"]);
    case "pinned":
    case "archived":
    case "overview":
      return r.pick([true, false, null, "yes", 1]);
    case "source":
      return r.pick(["x.txt", "한글: 1", "", null, "a\nb"]);
    case "ai-chat":
      return r.chance(0.7)
        ? r.pick([ulid(r), ulid(r).toLowerCase(), "01234567890123456789012345"])
        : r.pick(["chat-42", "", null, 3]);
    case "postapad":
      return r.pick([1, 2, 0, -1, null, "1"]);
    default:
      return null;
  }
}

/** New names for `renameLabel`: defined names (merge), NFD forms, and characters that can re-pair markup. */
const RENAME_TARGETS = [
  ...LABEL_SET,
  "중요".normalize("NFD"),
  "핵심",
  "a~~",
  "~~",
  "~",
  "x`y",
  "a\\",
  "<b",
  "*a",
  " sp ",
  "a]",
  "",
];

/** Half of the check and resolve ops carry a time to stamp, as with stamps turned on. */
function withTime(r, op) {
  return r.chance(0.5) ? { ...op, at: r.pick(["2026-12-05T14:02:11+09:00", "2026-12-05"]) } : op;
}

/** A random edit operation for `text`. */
function generateOp(r, text) {
  const idx = () => r.int(Math.min(6, listCount(text) + 1));
  switch (
    r.weighted([
      ["toggleCheckbox", 4],
      ["resolveLabel", 3],
      ["unresolveLabel", 3],
      ["renameLabel", 3],
      ["set", 6],
      ["remove", 2],
      ["adopt", 2],
      ["create", 1],
      ["setDue", 4],
      ["setStart", 3],
    ])
  ) {
    case "setDue":
    case "setStart":
      return {
        op: r.pick(["setDue", "setStart"]),
        line: r.int(Math.min(12, text.split("\n").length + 1)),
        time: r.chance(0.2) ? null : r.pick(DATE_TIMES),
      };
    case "toggleCheckbox":
      return withTime(r, { op: "toggleCheckbox", index: idx() });
    case "resolveLabel":
      return withTime(r, { op: "resolveLabel", index: idx() });
    case "unresolveLabel":
      return { op: "unresolveLabel", index: idx() };
    case "renameLabel":
      return { op: "renameLabel", from: r.pick(LABEL_SET), to: r.pick(RENAME_TARGETS) };
    case "set": {
      const key = r.pick(KNOWN_KEYS);
      return { op: "set", key, value: opValue(r, key) };
    }
    case "remove":
      return { op: "remove", key: r.pick(KNOWN_KEYS) };
    case "adopt":
      return { op: "adopt", id: ulid(r), created: dateTime(r), updated: dateTime(r) };
    default: {
      const meta = { id: ulid(r), created: dateTime(r), updated: dateTime(r) };
      for (const key of KNOWN_KEYS) {
        if (!(key in meta) && r.chance(0.3)) meta[key] = opValue(r, key);
      }
      return { op: "create", meta, body: r.chance(0.5) ? "" : bodyText(r, () => "\n") };
    }
  }
}

/**
 * Tokens that the mutation pass inserts: structural characters of YAML, Markdown and JSON, line
 * endings, and characters whose UTF-8 and UTF-16 lengths differ (Hangul, astral, combining, BOM).
 */
const MUTATION_TOKENS = [
  "[[",
  "]]",
  "](",
  "https://",
  "www.",
  "<",
  "-",
  "---",
  "[",
  "]",
  "{",
  "}",
  ",",
  ":",
  ": ",
  "#",
  " #",
  "~",
  "~~",
  "`",
  "```",
  '"',
  "'",
  "\\",
  "\\u",
  "\\ud83d",
  "|",
  ">",
  "&a ",
  "*",
  "!",
  "?",
  "*",
  " ",
  "\t",
  "\n",
  "\r",
  "\r\n",
  "  ",
  "- [ ] ",
  "[x]",
  " ✅ 2026-12-05T14:02:11+09:00",
  "✅",
  " ✅️ 2026-12-05",
  " 📅 2026-12-10",
  " 🛫 2026-12-07",
  "📅",
  "🛫",
  " 📅️ 2026-12-10T17:00:00+09:00",
  "한",
  "하",
  "😀",
  "́",
  "﻿",
  " ",
  "\u0085",
  " ",
  "\u0000",
  "\u001b",
];

/**
 * Byte-level noise on top of the structured text: inserts tokens, deletes or duplicates ranges of
 * code points. Finds edge cases the grammar above never writes (and panics on odd input).
 */
export function mutateText(r, text, tokens = MUTATION_TOKENS) {
  let cps = [...text];
  for (let n = 1 + r.int(4); n > 0; n--) {
    const at = r.int(cps.length + 1);
    switch (
      r.weighted([
        ["insert", 6],
        ["delete", 3],
        ["duplicate", 1],
      ])
    ) {
      case "insert":
        cps.splice(at, 0, ...r.pick(tokens));
        break;
      case "delete":
        cps.splice(at, 1 + r.int(4));
        break;
      default:
        cps = [...cps.slice(0, at), ...cps.slice(at, at + 1 + r.int(40)), ...cps.slice(at)];
    }
  }
  return cps.join("");
}

/** Case `i` of run `seed`: the note text and one to three edit requests. */
export function generateCase(seed, i) {
  const r = makeRng(caseSeed(seed, i));
  let text = generateText(r);
  if (r.chance(0.3)) text = mutateText(r, text);
  const ops = Array.from({ length: 1 + r.int(3) }, () => generateOp(r, text));
  return { index: i, text, ops };
}
