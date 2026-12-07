// `labelCandidates` is the label scan with "defined" replaced by "a valid name": for any label set S the
// names `findLabelMatches` finds are the candidates that are in S.

import { describe, expect, it } from "vitest";
import { findLabelMatches, labelCandidates } from "./labels";

describe("labelCandidates", () => {
  it("finds bracket names once, in order, NFC", () => {
    expect(labelCandidates("[foo] and [중요] and [foo] [á]")).toEqual(["foo", "중요", "á"]);
  });

  it("skips code spans, code blocks, escapes, links, images, note links", () => {
    const body = [
      "`[a]` \\[b] [c](u) ![d](u) [[e]] [f] [g]",
      "",
      "[h]: http://x",
      "",
      "```",
      "[i]",
      "```",
      "[ok]",
    ].join("\n");
    expect(labelCandidates(body)).toEqual(["f", "g", "ok"]);
  });

  it("does not take whitespace-only or padded names", () => {
    expect(labelCandidates("- [ ] task [ x ] [  ]")).toEqual([]);
  });

  it("uses the label name rule's whitespace (U+0085 is whitespace, U+FEFF is not)", () => {
    expect(labelCandidates("[\u0085a] [a\u0085] [b﻿] [　c]")).toEqual(["b﻿"]);
  });

  it("does not take checkboxes or footnote references", () => {
    const body = ["- [x] done", "- [ ] open", "note[^1]", "", "[^1]: text"].join("\n");
    expect(labelCandidates(body)).toEqual([]);
  });

  it("handles Korean names and nested brackets", () => {
    expect(labelCandidates("[긴급 건] [안 [중요]] [중요]")).toEqual(["긴급 건", "중요"]);
  });

  it("returns [] for text without brackets", () => {
    expect(labelCandidates("plain text")).toEqual([]);
  });

  it("equals findLabelMatches restricted to any set (corpus and fuzz)", () => {
    const corpus = [
      "Labels: [중요] and ~~[idea]~~ ✅ 2026-12-05T14:02:11+09:00.",
      "Not labels: `[중요]` code, [중요](https://example.com) link, \\[긴급] escaped, ![idea](pic.png) image, [maybe] undefined.",
      "- [ ] open [중요]",
      "- [x] done ~~[idea]~~",
      "[[note]] and [^1]",
      "",
      "[^1]: footnote",
    ].join("\n");
    const pieces = [
      "[a]",
      "[b c]",
      "`[a]`",
      "\\[a]",
      "- [x] ",
      "\\[a] [a]",
      "[a](u)",
      "![a](u)",
      "[[a]]",
      "~~[a]~~",
      "[ ]",
      "[x]",
      "[^1]",
      "[중요]",
      "[",
      "]",
      "\n",
      "\n\n",
      " ",
      "text ",
      "```\n",
      "[a]: u\n",
      "> ",
      "- ",
    ];
    let seed = 7;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const bodies = [corpus];
    for (let i = 0; i < 1000; i++) {
      let b = "";
      for (let k = 0, n = 3 + rnd(14); k < n; k++) b += pieces[rnd(pieces.length)]!;
      bodies.push(b);
    }
    const sets = [["a"], ["b c", "중요"], ["x", "^1", "a"], ["maybe", "idea"]];
    for (const b of bodies) {
      const cands = new Set(labelCandidates(b));
      for (const s of sets) {
        const got = [...new Set(findLabelMatches(b, s).map((m) => m.name))].sort();
        const want = s.filter((n) => cands.has(n)).sort();
        expect(got, b).toEqual(want);
      }
    }
  });
});
