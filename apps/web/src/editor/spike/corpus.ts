// Fixture corpus for the full-WYSIWYG comparison: note bodies that exercise the Markdown a WYSIWYG engine is
// most likely to rewrite (marker variants, escapes, list shapes, blank lines, tables, Korean, CRLF). Pure data
// (no imports), so it can be loaded by unit tests and by out-of-repo measurement scripts alike.
//
// Every case is plain author-written text; nothing comes from user files.

export interface CorpusCase {
  name: string;
  /** Area, for grouping results: emphasis, list, quote, table, task, break, escape, blank, korean, code, link, misc. */
  area: string;
  text: string;
}

const base: CorpusCase[] = [
  // ---- emphasis variants
  { name: "em-star", area: "emphasis", text: "Some *italic* text.\n" },
  { name: "em-underscore", area: "emphasis", text: "Some _italic_ text.\n" },
  { name: "strong-star", area: "emphasis", text: "Some **bold** text.\n" },
  { name: "strong-underscore", area: "emphasis", text: "Some __bold__ text.\n" },
  { name: "strong-em-triple", area: "emphasis", text: "Some ***both*** text.\n" },
  { name: "strong-em-mixed", area: "emphasis", text: "Some **_both_** and _**both**_.\n" },
  { name: "strike", area: "emphasis", text: "Some ~~struck~~ text.\n" },
  { name: "strike-single", area: "emphasis", text: "Some ~struck~ text.\n" },
  { name: "code-span", area: "emphasis", text: "Run `npm test` now.\n" },
  { name: "code-span-backticks", area: "emphasis", text: "Use `` a`b `` here.\n" },
  { name: "intraword-star", area: "emphasis", text: "un*frigging*believable\n" },

  // ---- escapes and literal punctuation
  { name: "escape-star", area: "escape", text: "Price is 5 \\* 3 and 2 * 4.\n" },
  { name: "escape-ordered", area: "escape", text: "2024\\. A year.\n" },
  { name: "escape-hash", area: "escape", text: "\\# not a heading\n" },
  { name: "literal-underscore", area: "escape", text: "snake_case_name and file_v2_final.md\n" },
  { name: "literal-brackets", area: "escape", text: "array[0] and [not a link]\n" },
  { name: "literal-lt", area: "escape", text: "a < b and c > d\n" },
  { name: "unneeded-escape", area: "escape", text: "Keep \\(this\\) as typed.\n" },

  // ---- lists
  { name: "bullet-dash", area: "list", text: "- one\n- two\n- three\n" },
  { name: "bullet-star", area: "list", text: "* one\n* two\n" },
  { name: "bullet-plus", area: "list", text: "+ one\n+ two\n" },
  { name: "ordered-dot", area: "list", text: "1. one\n2. two\n3. three\n" },
  { name: "ordered-paren", area: "list", text: "1) one\n2) two\n" },
  { name: "ordered-all-ones", area: "list", text: "1. one\n1. two\n1. three\n" },
  { name: "ordered-start", area: "list", text: "7. seven\n8. eight\n" },
  { name: "nested-2", area: "list", text: "- a\n  - b\n    - c\n- d\n" },
  { name: "nested-4", area: "list", text: "- a\n    - b\n        - c\n- d\n" },
  { name: "nested-tab", area: "list", text: "- a\n\t- b\n- c\n" },
  { name: "nested-mixed", area: "list", text: "1. step\n   - detail\n   - detail\n2. step\n" },
  { name: "loose-list", area: "list", text: "- a\n\n- b\n\n- c\n" },
  {
    name: "list-paragraph",
    area: "list",
    text: "- item\n\n  continued paragraph\n- next\n",
  },
  { name: "list-after-para", area: "list", text: "Intro line\n- a\n- b\n" },

  // ---- checkboxes
  { name: "task-basic", area: "task", text: "- [ ] todo\n- [x] done\n" },
  { name: "task-upper-x", area: "task", text: "- [X] done\n" },
  { name: "task-star", area: "task", text: "* [ ] todo\n" },
  { name: "task-ordered", area: "task", text: "1. [ ] first\n2. [x] second\n" },
  { name: "task-nested", area: "task", text: "- [ ] parent\n  - [x] child\n" },
  { name: "task-korean", area: "task", text: "- [ ] **보고서** 제출\n- [x] 회의 준비\n" },

  // ---- quotes
  { name: "quote", area: "quote", text: "> quoted\n> more\n" },
  { name: "quote-lazy", area: "quote", text: "> quoted\nlazy continuation\n" },
  { name: "quote-nested", area: "quote", text: "> outer\n>> inner\n> outer again\n" },
  { name: "quote-nested-spaced", area: "quote", text: "> outer\n> > inner\n" },
  { name: "quote-list", area: "quote", text: "> - a\n> - b\n" },
  { name: "quote-no-space", area: "quote", text: ">tight\n" },

  // ---- thematic breaks and headings ("---" in the body)
  { name: "hr-dash", area: "break", text: "above\n\n---\n\nbelow\n" },
  { name: "hr-star", area: "break", text: "above\n\n***\n\nbelow\n" },
  { name: "hr-underscore", area: "break", text: "above\n\n___\n\nbelow\n" },
  { name: "hr-spaced", area: "break", text: "above\n\n- - -\n\nbelow\n" },
  { name: "setext-h2-dash", area: "break", text: "Title\n---\n\nbody\n" },
  { name: "setext-h1", area: "break", text: "Title\n=====\n" },
  { name: "atx-closed", area: "break", text: "## Title ##\n" },
  { name: "atx-no-blank", area: "break", text: "# Title\nbody right after\n" },
  { name: "hard-break-spaces", area: "break", text: "line one  \nline two\n" },
  { name: "hard-break-backslash", area: "break", text: "line one\\\nline two\n" },
  { name: "soft-break", area: "break", text: "line one\nline two\n" },

  // ---- blank lines and whitespace
  { name: "blank-multi", area: "blank", text: "para one\n\n\n\npara two\n" },
  { name: "no-final-newline", area: "blank", text: "no newline at end" },
  { name: "two-final-newlines", area: "blank", text: "text\n\n" },
  { name: "trailing-spaces", area: "blank", text: "text with trailing space \nnext\n" },
  { name: "leading-blank", area: "blank", text: "\n\nstarts with blanks\n" },
  { name: "indent-para", area: "blank", text: "  indented paragraph\n" },

  // ---- tables
  {
    name: "table-aligned",
    area: "table",
    text: "| a | b |\n| --- | --- |\n| 1 | 2 |\n",
  },
  {
    name: "table-padded",
    area: "table",
    text: "| name  | qty |\n|:------|----:|\n| apple |   3 |\n| kiwi  |  12 |\n",
  },
  { name: "table-no-outer-pipes", area: "table", text: "a | b\n--|--\n1 | 2\n" },
  {
    name: "table-escaped-pipe",
    area: "table",
    text: "| expr | note |\n| --- | --- |\n| `a \\| b` | pipe |\n",
  },
  {
    name: "table-korean",
    area: "table",
    text: "| 항목 | 담당 |\n| --- | --- |\n| **회의** | 김 |\n",
  },
  { name: "table-ragged", area: "table", text: "| a | b |\n| - | - |\n| 1 |\n| 1 | 2 | 3 |\n" },

  // ---- Korean (flanking rules matter: CommonMark emphasis next to Hangul and punctuation)
  { name: "ko-bold-particle", area: "korean", text: "**한글**은 잘 된다.\n" },
  { name: "ko-bold-quote-particle", area: "korean", text: '**"인용"**은 강조가 안 된다.\n' },
  { name: "ko-italic", area: "korean", text: "*기울임*과 _밑줄_\n" },
  {
    name: "ko-mixed",
    area: "korean",
    text: "# 회의록\n\n- **결정**: 다음 주 배포\n- ~~취소~~ 항목\n",
  },
  { name: "ko-label", area: "korean", text: "[중요] 마감 확인 ~~[긴급]~~\n" },

  // ---- code
  { name: "fence-backtick", area: "code", text: "```js\nconst a = 1;  \n```\n" },
  { name: "fence-tilde", area: "code", text: "~~~\n**not bold**\n~~~\n" },
  { name: "fence-long", area: "code", text: "````\n```\ninner\n```\n````\n" },
  { name: "fence-unclosed", area: "code", text: "```\nnever closed\n" },
  { name: "indented-code", area: "code", text: "para\n\n    code line\n    more\n" },

  // ---- links and inline HTML
  { name: "link-inline", area: "link", text: "See [docs](https://example.com/a_b).\n" },
  { name: "link-title", area: "link", text: 'See [docs](https://example.com "Title").\n' },
  {
    name: "link-reference",
    area: "link",
    text: "See [docs][d].\n\n[d]: https://example.com\n",
  },
  { name: "autolink-angle", area: "link", text: "<https://example.com>\n" },
  { name: "autolink-bare", area: "link", text: "Visit https://example.com today.\n" },
  { name: "image", area: "link", text: "![alt text](pic.png)\n" },
  { name: "wiki-link", area: "link", text: "See [[01JEXAMPLE|the note]].\n" },
  { name: "inline-html", area: "link", text: "Press <kbd>Ctrl</kbd> now.\n" },
  { name: "html-comment", area: "link", text: "<!-- hidden -->\nvisible\n" },

  // ---- a realistic mixed note
  {
    name: "mixed-note",
    area: "misc",
    text:
      "# Weekly sync\n\n" +
      "Attendees: Kim, Lee\n\n" +
      "## Decisions\n\n" +
      "* Ship **v2** on _Friday_\n" +
      "* Keep `legacy_mode` for 1 week\n\n" +
      "## Tasks\n\n" +
      "- [ ] write notes\n" +
      "- [x] book room\n\n" +
      "| who | what |\n|-----|------|\n| Kim | deploy |\n\n" +
      "---\n\n" +
      "> Note: rollback plan in doc\n",
  },
];

/** The same text with every "\n" turned into "\r\n". */
export const toCrlf = (s: string): string => s.replace(/\n/g, "\r\n");

/** The corpus: every base case, plus a CRLF twin of each. */
export const WYSIWYG_CORPUS: readonly CorpusCase[] = [
  ...base,
  ...base.map((c) => ({ name: `${c.name}-crlf`, area: "crlf", text: toCrlf(c.text) })),
];
