import { describe, expect, it } from "vitest";
import { encodeUtf8 } from "../common";
import { inlineTags } from "../markdown/folder";
import { obsidianExporter, obsidianImporter } from "./index";
import type { ConvertContext, ExportNote, SourceFile } from "../types";
import type { Ulid } from "../../format/types";

const ctx = (ids: string[] = []): ConvertContext => {
  let n = 0;
  return {
    now: Date.UTC(2026, 11, 8, 1, 0, 0),
    offsetMinutes: 540,
    newId: () => {
      const id = ids[n++];
      if (id === undefined) throw new Error("no more ids");
      return id as Ulid;
    },
  };
};
const file = (path: string, text: string): SourceFile => ({ path, bytes: encodeUtf8(text) });
const ID1 = "01JFD3Q8ZK7W2N5V9XGMRT4C01";
const ID2 = "01JFD3Q8ZK7W2N5V9XGMRT4C02";

describe("inlineTags", () => {
  it("finds tags outside code, links and urls", () => {
    const body = [
      "a #one b #two/three #4 #5a",
      "`#code` [[N#h]] https://x.test/#frag [l](#anchor)",
      "```",
      "#fenced",
      "```",
      "x#notatag",
    ].join("\n");
    expect(inlineTags(body)).toEqual(["one", "two/three", "5a"]);
  });
});

describe("obsidian import", () => {
  it("calls newId only for notes without an id, in path order", () => {
    const own = `---\nid: ${ID2}\ncreated: 2026-01-01T00:00:00+09:00\nupdated: 2026-01-01T00:00:00+09:00\npostapad: 1\n---\nhello\n`;
    const r = obsidianImporter.convert([file("b.md", "x\n"), file("a.md", own)], ctx([ID1]));
    expect(r.notes.map((n) => [n.sourcePath, n.id])).toEqual([
      ["a.md", ID2],
      ["b.md", ID1],
    ]);
  });

  it("skips invalid frontmatter and invalid UTF-8", () => {
    const files: SourceFile[] = [
      file("bad.md", "---\na: [\n---\nx"),
      { path: "u.md", bytes: Uint8Array.from([0xff, 0xfe]) },
    ];
    const r = obsidianImporter.convert(files, ctx());
    expect(r.notes).toEqual([]);
    expect(r.report.skipped).toEqual([
      { path: "bad.md", reason: "invalid-frontmatter" },
      { path: "u.md", reason: "invalid-utf8" },
    ]);
  });

  it("keeps a missing embed as written and counts it", () => {
    const r = obsidianImporter.convert([file("a.md", "# A\n\n![[nothing.png]]\n")], ctx([ID1]));
    expect(r.notes[0]?.text).toContain("![[nothing.png]]");
    expect(r.report.lossy).toEqual({ "missing-attachment": 1 });
  });

  it("attaches a file to every note that embeds it", () => {
    const files = [
      file("a.md", "# A\n\n![[p.png]]\n"),
      file("b.md", "# B\n\n![[p.png]]\n"),
      file("p.png", "x"),
    ];
    const r = obsidianImporter.convert(files, ctx([ID1, ID2]));
    expect(r.notes.map((n) => n.attachments.length)).toEqual([1, 1]);
    expect(r.report.lossy).toEqual({ "attachment-duplicated": 1 });
  });

  it("never throws on random or truncated input", () => {
    let seed = 7;
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pieces = [
      "![[",
      "]]",
      "[[",
      "|",
      "#",
      "`",
      "```\n",
      "![](",
      ")",
      "---\n",
      "tags: [",
      "\n",
      "é",
    ];
    for (let i = 0; i < 200; i++) {
      let t = "";
      for (let k = 0; k < 20; k++) t += pieces[Math.floor(rnd() * pieces.length)]!;
      for (const cut of [t, t.slice(0, Math.floor(t.length / 2))]) {
        let n = 0;
        const c: ConvertContext = {
          ...ctx(),
          newId: () => `01JFD3Q8ZK7W2N5V9XGMRT4${String(100 + n++)}` as Ulid,
        };
        expect(() =>
          obsidianImporter.convert([file("f.md", cut), file("g.png", "x")], c),
        ).not.toThrow();
      }
    }
  });
});

describe("obsidian export", () => {
  const note = (id: string, fileName: string, text: string, group = ""): ExportNote => ({
    id: id as Ulid,
    group,
    fileName,
    text,
    attachments: [],
  });
  const head = (id: string): string =>
    `---\nid: ${id}\ncreated: 2026-01-01T00:00:00+09:00\nupdated: 2026-01-01T00:00:00+09:00\npostapad: 1\n---\n`;

  it("uses the path as target when two files share a stem", () => {
    const a = note(ID1, "Plan.md", `${head(ID1)}see [[${ID2}#h|t]]\n`, "A");
    const b = note(ID2, "plan.md", head(ID2), "B");
    const out = obsidianExporter.export([a, b], { now: 0, offsetMinutes: 0 });
    expect(new TextDecoder().decode(out.files[0]?.bytes)).toContain("[[B/plan#h|t]]");
  });

  it("restores an edited export", () => {
    const a = note(ID1, "A.md", `${head(ID1)}see [[${ID2}]]\n`);
    const b = note(ID2, "B.md", head(ID2));
    const out = obsidianExporter.export([a, b], { now: 0, offsetMinutes: 0 });
    const files = out.files.map((f) => ({
      path: f.path,
      bytes: f.path === "A.md" ? encodeUtf8(new TextDecoder().decode(f.bytes) + "more\n") : f.bytes,
    }));
    const back = obsidianImporter.convert(files, ctx());
    expect(back.notes.map((n) => n.text)).toEqual([`${a.text}more\n`, b.text]);
  });
});
