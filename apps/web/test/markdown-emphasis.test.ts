import { Autolink, TaskList, parser } from "@lezer/markdown";
import { describe, expect, it } from "vitest";
import { isCjk } from "@postapad/core";
import { markdownParser } from "../src/editor/markdown";
import { GfmStrikethrough } from "../src/editor/markdown-strike";
import { GfmTable } from "../src/editor/markdown-table";

const names = (p: { parse(s: string): { iterate(o: object): void } }, text: string): string[] => {
  const out: string[] = [];
  p.parse(text).iterate({
    enter: (n: { name: string }) => {
      out.push(n.name);
    },
  });
  return out;
};
const stock = parser.configure([GfmTable, TaskList, GfmStrikethrough, Autolink]);
const strong = (t: string) => names(markdownParser, t).includes("StrongEmphasis");
const em = (t: string) => names(markdownParser, t).includes("Emphasis");

describe("CJK emphasis", () => {
  it("bold closes before a Hangul particle after punctuation", () => {
    expect(strong("**대화형 정리 증명기(Interactive Theorem Prover, ITP)**이자")).toBe(true);
    expect(strong("이것은**(강조)**입니다")).toBe(true);
    expect(strong("「**인용**」이다")).toBe(true);
    expect(strong("**日本語（テスト）**です")).toBe(true);
    expect(strong("**中文（测试）**的")).toBe(true);
    expect(em("*(강조)*입니다")).toBe(true);
  });
  it("a code point outside the BMP next to the run counts as CJK", () => {
    expect(strong("**(a)**𠀀")).toBe(true);
    expect(strong("𠀀**(a)**")).toBe(true);
  });
  it("underscore and tilde keep the stock rule", () => {
    expect(strong("__ITP)__이자")).toBe(false);
    expect(names(markdownParser, "snake_case_이름")).not.toContain("Emphasis");
    expect(names(markdownParser, "~~[긴급]~~한")).toEqual(names(stock, "~~[긴급]~~한"));
  });
  it("text without CJK neighbours reads exactly as the stock parser reads it", () => {
    const samples = [
      'a**"foo"**b',
      "**foo**bar",
      "**(foo)**bar",
      "foo**(bar)**",
      "*foo bar*",
      "** foo**",
      "**foo **",
      "*(*foo*)*",
      "foo*bar*",
      "***strong em***",
      "**a *b* c**",
      "*a **b** c*",
      "2 * 3 * 4",
      "**foo**\n**bar**",
      "_(foo)_bar",
      "**한국어** text",
      "text **한국어**",
    ];
    for (const s of samples) expect(names(markdownParser, s), s).toEqual(names(stock, s));
  });
  it("isCjk", () => {
    for (const c of ["\u1112", "\u1161", "한", "あ", "カ", "中", "ㄅ", "「", "（", "𠀀"])
      expect(isCjk(c.codePointAt(0)!), c).toBe(true);
    for (const c of ["a", "1", ")", " ", "é", "*"]) expect(isCjk(c.codePointAt(0)!), c).toBe(false);
  });
});
