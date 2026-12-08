import { describe, expect, it } from "vitest";
import { deriveTitle, displayTitle } from "../content/title";
import { parseNote } from "../format/parse";
import { findEmbeds, findLinks, formatEmbed, parseEmbedInside } from "../links/index";
import {
  attachmentNameFor,
  isValidAttachmentName,
  matchAttachment,
  uniqueAttachmentName,
} from "./index";
import { AttachmentNames } from "./names";

const embeds = (body: string) =>
  findEmbeds(body).map((e) => [body.slice(e.from, e.to), e.name, e.block]);

describe("embed syntax (FORMAT.md 6.5)", () => {
  it("a line holding only an embed is a block embed", () => {
    expect(embeds("![[notes.txt]]\n")).toEqual([["![[notes.txt]]", "notes.txt", true]]);
    expect(embeds("text\n   ![[a b.txt]] \t\r\nmore")).toEqual([["![[a b.txt]]", "a b.txt", true]]);
  });
  it("an embed with other text on its line, or in a list, quote, heading or table, is inline", () => {
    expect(embeds("see ![[a.txt]] here")).toEqual([["![[a.txt]]", "a.txt", false]]);
    expect(embeds("- ![[a.txt]]\n> ![[b.txt]]\n# ![[c.txt]]\n")).toEqual([
      ["![[a.txt]]", "a.txt", false],
      ["![[b.txt]]", "b.txt", false],
      ["![[c.txt]]", "c.txt", false],
    ]);
    expect(embeds("| h |\n| - |\n| ![[t.txt]] |\n")).toEqual([["![[t.txt]]", "t.txt", false]]);
  });
  it("is never a note link; an escaped ! gives a link", () => {
    const s = findLinks("![[Reading list]] and \\![[Reading list]]");
    expect(s.embeds.map((e) => e.name)).toEqual(["Reading list"]);
    expect(s.notes).toHaveLength(1);
    expect(s.notes[0]!.from).toBe(24);
  });
  it("the inside is unescaped and trimmed; | and # belong to the name; empty is text", () => {
    expect(parseEmbedInside(" a\\]b#c|d.txt ")).toBe("a]b#c|d.txt");
    expect(embeds("![[]] ![[ ]] ![[a\nb]] ![[a[b]] `![[code.txt]]`")).toEqual([]);
    expect(embeds("```\n![[fenced.txt]]\n```\n\n    ![[indented.txt]]\n")).toEqual([]);
  });
  it("no bare URL inside an embed name", () => {
    const s = findLinks("![[www.example.com.txt]]");
    expect(s.urls).toEqual([]);
    expect(s.embeds).toHaveLength(1);
  });
  it("formatEmbed escapes what the scanner reads and refuses names that would not read back", () => {
    for (const name of ["notes.txt", "a [b] c.txt", "x`y<z.md", "c#|d.txt", "회의 메모.txt"]) {
      const e = formatEmbed(name);
      expect(findEmbeds(e)).toEqual([{ from: 0, to: e.length, name, block: true }]);
    }
    expect(formatEmbed("a [b].txt")).toBe("![[a \\[b\\].txt]]");
    for (const bad of ["", " a.txt", "a.txt ", "a\nb", "a\rb"])
      expect(() => formatEmbed(bad)).toThrow(RangeError);
  });
  it("the derived title shows an embed as its name", () => {
    expect(displayTitle(parseNote("![[meeting notes.txt]]\nbody\n"))).toBe("meeting notes.txt");
    expect(deriveTitle("A ![[x.txt]] and !\n")).toBe("A x.txt and !");
    expect(deriveTitle("\\![[Plan|the plan]]\n")).toBe("!the plan");
  });
});

describe("attachment names", () => {
  it("cleans a picked file name and keeps its extension", () => {
    expect(attachmentNameFor("notes.txt")).toBe("notes.txt");
    expect(attachmentNameFor("C:\\Users\\me\\a:b?.txt")).toBe("a-b-.txt");
    expect(attachmentNameFor("  .hidden ")).toBe("hidden");
    expect(attachmentNameFor("con.txt")).toBe("con_.txt");
    expect(attachmentNameFor("...")).toBe("Untitled");
    expect(attachmentNameFor("회의\t메모.md")).toBe("회의 메모.md");
    const long = attachmentNameFor(`${"가".repeat(80)}.txt`);
    expect(long.endsWith(".txt")).toBe(true);
    expect(isValidAttachmentName(long)).toBe(true);
  });
  it("suffixes a name taken under NFC and case folding before the extension", () => {
    expect(uniqueAttachmentName("a.txt", ["b.txt"])).toBe("a.txt");
    expect(uniqueAttachmentName("a.txt", ["A.TXT", "a (2).txt"])).toBe("a (3).txt");
    expect(uniqueAttachmentName("01jfd3q8zk7w2n5v9xgmrt4b6c", [])).toBe(
      "01jfd3q8zk7w2n5v9xgmrt4b6c (2)",
    );
    expect(uniqueAttachmentName("01JFD3Q8ZK7W2N5V9XGMRT4B6C.txt", [])).toBe(
      "01JFD3Q8ZK7W2N5V9XGMRT4B6C.txt",
    );
    expect(uniqueAttachmentName("readme", ["README"])).toBe("readme (2)");
  });
  it("matches exactly first, then under NFC and case folding; invalid names match nothing", () => {
    expect(matchAttachment("a.txt", ["A.txt", "a.txt"])).toBe("a.txt");
    expect(matchAttachment("a.txt", ["A.TXT"])).toBe("A.TXT");
    expect(matchAttachment("b.txt", ["A.TXT"])).toBeNull();
    expect(matchAttachment("a|b.txt", ["a|b.txt"])).toBeNull();
  });
});

describe("AttachmentNames", () => {
  it("gives the same names as uniqueAttachmentName, one at a time", () => {
    const wanted = [
      "a.txt",
      "A.TXT",
      "a (2).txt",
      "a.txt",
      "b.png",
      "b.png",
      "01JF8Z6Q3W5X7Y9A1B2C3D4E5F",
    ];
    const names = new AttachmentNames();
    const used: string[] = [];
    for (const w of wanted) {
      const expected = uniqueAttachmentName(w, used);
      used.push(expected);
      expect(names.unique(w)).toBe(expected);
    }
  });

  it("stays fast for tens of thousands of equal names", () => {
    const names = new AttachmentNames();
    const out = new Set<string>();
    const t0 = Date.now();
    for (let i = 0; i < 20000; i++) out.add(names.unique("same.png"));
    expect(out.size).toBe(20000);
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
