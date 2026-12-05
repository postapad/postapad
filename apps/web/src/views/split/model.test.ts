import { describe, expect, it } from "vitest";
import { mergeParts, splitByHeadings, findHeadings } from "./model";

const FM = "---\nid: 01J0000000000000000000000A\ntitle: Doc\n---\n";

describe("split by heading", () => {
  it("cuts at the shallowest heading and keeps the children in their part", () => {
    const text = `${FM}intro\n# One\na\n## Child\nb\n# Two\nc\n`;
    const r = splitByHeadings(text);
    expect(r.level).toBe(1);
    expect(r.levels).toEqual([1, 2]);
    expect(r.parts.map((p) => [p.level, p.title])).toEqual([
      [0, ""],
      [1, "One"],
      [1, "Two"],
    ]);
    expect(r.parts[1]!.text).toBe("# One\na\n## Child\nb\n");
    expect(r.head).toBe(FM);
    expect(splitByHeadings(text, 2).parts.map((p) => p.title)).toEqual(["", "One", "Child", "Two"]);
  });

  it("ignores headings in code fences, including unclosed ones", () => {
    const text = "# A\n```\n# not\n```\n~~~~\n# no\n~~~\n# still inside\n";
    expect(findHeadings(text).map((h) => h.title)).toEqual(["A"]);
  });

  it("always merges back to the stored text byte for byte", () => {
    const samples = [
      "",
      "no headings\r\nat all",
      `${FM}# 제목\r\n본문\r\n\r\n## 둘째\r\n끝`,
      "---\nnot frontmatter?\n# H\n",
      "﻿" + FM + "# A\n\n\n# B",
      "#nospace\n# real\n    # indented code\n",
      "# a #\n## b ##   \n###\n",
      "```\n# open fence never closed\n# x",
    ];
    for (const text of samples) {
      for (const level of [0, 1, 2, 3]) {
        const r = splitByHeadings(text, level);
        expect(r.head + mergeParts(r.parts)).toBe(text);
      }
    }
  });

  it("a note without headings is one part", () => {
    const r = splitByHeadings("just text\n");
    expect(r.parts).toHaveLength(1);
    expect(r.parts[0]!.level).toBe(0);
  });
});
