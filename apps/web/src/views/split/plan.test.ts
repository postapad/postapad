import { createFlattenVault, flattenBody, splitNoteSource } from "@postapad/core";
import { describe, expect, it } from "vitest";
import { movedAnchors, parentAfterSplit, planSplit, repointLinks } from "./plan";

const P = "01J0000000000000000000000P";
const A = "01J0000000000000000000000A";
const B = "01J0000000000000000000000B";
const C = "01J0000000000000000000000C";
const fm = (extra = "") => `---\nid: ${P}\n${extra}---\n`;

describe("split plan", () => {
  it("replaces every H2 section by an embed line; flatten gives the original body", () => {
    const body = "intro\n\n## One\nfirst\n\n## Two\nsecond\n\n## Three\nthird\n";
    const text = fm() + body;
    const plan = planSplit(text, 2);
    expect(plan.children.map((c) => c.title)).toEqual(["One", "Two", "Three"]);
    const parent = parentAfterSplit(plan, [A, B, C], "inline");
    expect(parent).toBe(`${fm()}intro\n\n![[${A}|One]]\n\n![[${B}|Two]]\n\n![[${C}|Three]]\n`);
    const kids = new Map(plan.children.map((c, i) => [[A, B, C][i]!, c.body] as const));
    const vault = createFlattenVault([
      { key: P, id: P, trashed: false, code: false, body: splitNoteSource(parent).body },
      ...[...kids].map(([id, b]) => ({ key: id, id, trashed: false, code: false, body: b })),
    ] as never);
    expect(flattenBody(P, vault)).toBe(body);
  });

  it("never cuts at headings inside fenced code", () => {
    const text = fm() + "## A\n```\n## not\n```\n## B\nb\n";
    expect(planSplit(text, 2).children.map((c) => c.title)).toEqual(["A", "B"]);
  });

  it("gives a part the local labels it uses", () => {
    const text = fm("labels:\n  - todo\n  - other\n") + "## A\n[todo] x\n## B\nnone\n";
    const plan = planSplit(text, 2);
    expect(plan.children[0]!.labels).toEqual(["todo"]);
    expect(plan.children[1]!.labels).toEqual([]);
  });

  it("lists the attachments a part embeds", () => {
    const text = fm() + "## A\n![[a.txt]]\n## B\nplain\n";
    const plan = planSplit(text, 2);
    expect(plan.children[0]!.attachments).toEqual(["a.txt"]);
    expect(plan.children[1]!.attachments).toEqual([]);
  });

  it("splits only the picked parts and writes links on request", () => {
    const text = fm() + "## A\na\n## B\nb";
    const plan = planSplit(text, 2, [plan0(text)]);
    expect(parentAfterSplit(plan, [A], "link")).toBe(`${fm()}[[${A}|A]]\n## B\nb`);
  });

  it("keeps a CRLF note's line endings and a last part without a final newline", () => {
    const text = fm() + "## A\r\na\r\n## B\r\nb";
    const plan = planSplit(text, 2);
    expect(plan.children[1]!.body).toBe("## B\r\nb");
    expect(parentAfterSplit(plan, [A, B], "inline")).toBe(`${fm()}![[${A}|A]]\r\n![[${B}|B]]`);
  });
});

function plan0(text: string): number {
  return planSplit(text, 2).candidates[0]!;
}

describe("repointing links to moved headings", () => {
  it("changes only the id of anchor links to moved headings", () => {
    const text = fm() + "## A\na\n### Sub\ns\n## B\nb\n";
    const plan = planSplit(text, 2);
    const moved = movedAnchors(text, plan, [A, B]);
    expect([...moved]).toEqual([
      ["A", A],
      ["Sub", A],
      ["B", B],
    ]);
    const other = `x [[${P}#B|see B]] and [[${P}#Sub]] and [[${P}]] and [[${P}#Gone|g]] end`;
    const r = repointLinks(other, P, moved);
    expect(r.count).toBe(2);
    expect(r.text).toBe(`x [[${B}#B|see B]] and [[${A}#Sub]] and [[${P}]] and [[${P}#Gone|g]] end`);
  });
});

describe("duplicate heading names", () => {
  it("does not repoint when the first heading of the name stays in the parent", () => {
    const text = fm() + "## X\nkeep\n## Y\ny\n## X\nmoved\n";
    const plan = planSplit(text, 2, [planSplit(text, 2).candidates[2]!]);
    expect([...movedAnchors(text, plan, [A])]).toEqual([]);
  });

  it("repoints when the first heading of the name is the one that moved", () => {
    const text = fm() + "## X\nmoved\n## Y\ny\n## X\nkeep\n";
    const plan = planSplit(text, 2, [planSplit(text, 2).candidates[0]!]);
    expect([...movedAnchors(text, plan, [A])]).toEqual([["X", A]]);
  });
});
