import { describe, expect, it } from "vitest";
import { encodeUtf8 } from "../common";
import { markdownImporter } from "./index";
import { obsidianImporter } from "../obsidian/index";
import type { ConvertContext, SourceFile } from "../types";
import type { Ulid } from "../../format/types";

const ctx = (): ConvertContext => {
  let n = 0;
  return {
    now: Date.UTC(2026, 11, 8, 1, 0, 0),
    offsetMinutes: 540,
    newId: () => `01JFD3Q8ZK7W2N5V9XGMRT4D0${String(n++)}` as Ulid,
  };
};
const file = (path: string, text: string): SourceFile => ({ path, bytes: encodeUtf8(text) });

describe("markdown import", () => {
  it("leaves inline #tags as text and adopts the note", () => {
    const r = markdownImporter.convert([file("a.md", "# A #tag\n")], ctx());
    const text = r.notes[0]?.text ?? "";
    expect(text).not.toContain("topics:");
    expect(text).toContain("source: a.md\n");
  });

  it("turns frontmatter tags into topics and keeps them", () => {
    const r = markdownImporter.convert([file("a.md", "---\ntags: '#x, y'\n---\nB\n")], ctx());
    const text = r.notes[0]?.text ?? "";
    expect(text).toContain('topics: [x, "y"]\n');
    expect(text).toContain("tags: '#x, y'\n");
  });

  it("skips dot-folders and reports them", () => {
    const r = markdownImporter.convert([file(".git/x.md", "x"), file("ok.md", "y")], ctx());
    expect(r.notes.map((n) => n.sourcePath)).toEqual(["ok.md"]);
    expect(r.report.skipped).toEqual([{ path: ".git/x.md", reason: "ignored-folder" }]);
  });

  it("keeps an inline image link as written and counts it", () => {
    const files = [
      file("a.md", "text ![i](p.png) more\n"),
      { path: "p.png", bytes: Uint8Array.of(1) },
    ];
    const r = markdownImporter.convert(files, ctx());
    expect(r.notes[0]?.text).toContain("text ![i](p.png) more");
    expect(r.notes[0]?.attachments.map((a) => a.name)).toEqual(["p.png"]);
    expect(r.report.lossy).toEqual({ "image-link-kept": 1 });
  });
});

describe("obsidian import, indexed lookups", () => {
  it("finds files by folder and prefers the nearest one", () => {
    const files = [
      file("x/Note.md", "# Note\n![[pic.png]] [[Other]]\n"),
      file("x/pic.png", "1"),
      file("pic.png", "2"),
      file("Other.md", "# Other\n"),
      file("sub/dir/Deep.md", "# Deep\n![[sub/dir/img.png]]\n"),
      file("sub/dir/img.png", "3"),
    ];
    const r = obsidianImporter.convert(files, ctx());
    const note = r.notes.find((n) => n.sourcePath === "x/Note.md")!;
    expect(note.attachments.map((a) => a.sourcePath)).toEqual(["x/pic.png"]);
    const deep = r.notes.find((n) => n.sourcePath === "sub/dir/Deep.md")!;
    expect(deep.attachments.map((a) => a.sourcePath)).toEqual(["sub/dir/img.png"]);
  });

  it("imports thousands of notes and files with many links, each resolved to its own attachment", () => {
    const N = 3000;
    const files: SourceFile[] = [];
    for (let i = 0; i < N; i++) {
      const next = String((i + 1) % N);
      files.push(
        file(
          `n/note${String(i)}.md`,
          `# N${String(i)}\n[[note${next}]] ![[img${String(i)}.png]]\n`,
        ),
      );
      files.push(file(`n/img${String(i)}.png`, "x"));
      files.push(file(`loose/s${String(i)}.png`, "y"));
    }
    let k = 0;
    const bigCtx: ConvertContext = {
      ...ctx(),
      newId: () => `01JFD3Q8ZK7W2N5V9XGM${String(100000 + k++).padStart(6, "0")}` as Ulid,
    };
    const r = obsidianImporter.convert(files, bigCtx);
    const notes = r.notes.filter((n) => n.sourcePath.startsWith("n/note"));
    expect(notes).toHaveLength(N);
    for (const n of notes) expect(n.attachments).toHaveLength(1);
    expect(new Set(notes.map((n) => n.attachments[0]!.sourcePath)).size).toBe(N);
    // The unreferenced files end up in one extra note.
    expect(r.notes).toHaveLength(N + 1);
  });
});
