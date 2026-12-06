// Note embeds in the editor (editor/note-embed/note-embed-model.ts) and the print plan (print/plan.ts): DOM-free.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBackend, parseNote } from "@postapad/core";
import { backlinksOf } from "../src/notes/backlinks";
import { createNote, getText, resetNotesForTests, saveText, startNotes } from "../src/notes/store";
import { resetSettingsStoreForTests } from "../src/settings/store";
import {
  insertNoteEmbedEdit,
  noteEmbedBlocks,
  toggleEmbedEdit,
} from "../src/editor/note-embed/note-embed-model";
import {
  DEFAULT_PRINT_OPTIONS,
  fencedCode,
  linkedNoteIds,
  normalizePrintOptions,
  startsWithTitle,
} from "../src/print/plan";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6C";
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6D";
const C = "01JFD3Q8ZK7W2N5V9XGMRT4B6E";

describe("noteEmbedBlocks", () => {
  it("finds block embeds with their line and source, not inline ones", () => {
    const view = `# T\n\n![[${A}|Part one]]\n\ntext ![[${B}]] inline\n`;
    const blocks = noteEmbedBlocks(view);
    expect(blocks).toHaveLength(1);
    const b = blocks[0]!;
    expect(b.id).toBe(A);
    expect(b.text).toBe("Part one");
    expect(view.slice(b.lineFrom, b.lineTo)).toBe(`![[${A}|Part one]]`);
    expect(b.source).toBe(`![[${A}|Part one]]`);
    expect(view[b.bang]).toBe("!");
  });

  it("starts after the frontmatter and ignores an embed in a code note", () => {
    const fm = "---\nid: X\n---\n";
    const view = `${fm}![[${A}]]\n`;
    expect(noteEmbedBlocks(view)[0]!.lineFrom).toBe(fm.length);
    const code = `---\nid: X\ncode: true\n---\n![[${A}]]\n`;
    expect(noteEmbedBlocks(code)).toEqual([]);
  });

  it("does not take an attachment embed or a title target", () => {
    expect(noteEmbedBlocks("![[photo.png]]\n\n![[Some title]]\n")).toEqual([]);
  });
});

describe("toggleEmbedEdit", () => {
  const apply = (view: string, r: { edit: { from: number; to: number; insert: string } }) =>
    view.slice(0, r.edit.from) + r.edit.insert + view.slice(r.edit.to);

  it("turns a link alone on its line into an embed that shows the note", () => {
    const view = `x\n[[${A}|Alpha]]\n`;
    const r = toggleEmbedEdit(view, 5)!;
    expect(apply(view, r)).toBe(`x\n![[${A}|Alpha]]\n`);
    expect(r.toEmbed).toBe(true);
    expect(r.block).toBe(true);
    expect(r.edit.selFrom).toBe(6);
  });

  it("says when the embed would only be a link (text on the line)", () => {
    const view = `see [[${A}|Alpha]] here\n`;
    const r = toggleEmbedEdit(view, 8)!;
    expect(apply(view, r)).toBe(`see ![[${A}|Alpha]] here\n`);
    expect(r.block).toBe(false);
  });

  it("turns an embed back into a link and keeps the caret on the same letter", () => {
    const view = `![[${A}|Alpha]]\n`;
    const r = toggleEmbedEdit(view, 10)!;
    expect(apply(view, r)).toBe(`[[${A}|Alpha]]\n`);
    expect(r.toEmbed).toBe(false);
    expect(r.edit.selFrom).toBe(9);
  });

  it("writes a title link as an id embed when its note is known, else does nothing", () => {
    const view = "[[Alpha note]]\n";
    const r = toggleEmbedEdit(view, 4, (t) => (t === "Alpha note" ? A : null))!;
    expect(apply(view, r)).toBe(`![[${A}|Alpha note]]\n`);
    expect(toggleEmbedEdit(view, 4, () => null)).toBeNull();
    expect(toggleEmbedEdit("plain\n", 2)).toBeNull();
  });

  it("is one change of a single character for an id link", () => {
    const view = `[[${A}]]\n`;
    const r = toggleEmbedEdit(view, 3)!;
    expect(r.edit.to - r.edit.from).toBe(0);
    expect(r.edit.insert).toBe("!");
  });
});

describe("insertNoteEmbedEdit", () => {
  it("writes the embed on a line of its own after the caret line", () => {
    const view = "# T\nword\n";
    const e = insertNoteEmbedEdit(
      view,
      { from: 6, to: 6 },
      { id: A, label: "Alpha", title: "Alpha" },
    );
    expect(view.slice(0, e.from) + e.insert + view.slice(e.to)).toBe(
      `# T\nword\n![[${A}|Alpha]]\n`,
    );
  });
});

describe("linkedNoteIds", () => {
  const resolve =
    (known: Record<string, string>) => (t: { kind: string; id?: string; title?: string }) => {
      const key = t.kind === "id" ? t.id! : known[t.title!];
      return key ? { state: "ok", keys: [key] } : { state: "missing", keys: [] };
    };

  it("lists linked and embedded notes once, in the order they appear, never the note itself", () => {
    const body = `[[${B}|b]] and ![[${A}]]\n\n![[${A}]] [[${B}]] [[${C}|c]] [[Gone]]\n`;
    const r = resolve({});
    expect(linkedNoteIds(body, r as never, C)).toEqual([B, A]);
  });

  it("resolves title links and skips quotes", () => {
    const body = `> [[${A}|quoted]]\n\nsee [[Named]]\n`;
    expect(linkedNoteIds(body, resolve({ Named: B }) as never, C)).toEqual([B]);
  });
});

describe("print options and helpers", () => {
  it("reads stored options field by field", () => {
    expect(normalizePrintOptions(null)).toEqual(DEFAULT_PRINT_OPTIONS);
    expect(normalizePrintOptions({ linked: "after", title: true, date: 3, extra: 1 })).toEqual({
      ...DEFAULT_PRINT_OPTIONS,
      linked: "after",
      title: true,
    });
    expect(normalizePrintOptions({ linked: "bogus" }).linked).toBe(DEFAULT_PRINT_OPTIONS.linked);
  });

  it("knows when a text already starts with its title heading", () => {
    expect(startsWithTitle("\n# Alpha #\n\ntext", "Alpha")).toBe(true);
    expect(startsWithTitle("text\n# Alpha\n", "Alpha")).toBe(false);
    expect(startsWithTitle("## Other\n", "Alpha")).toBe(false);
  });

  it("fences code longer than any backtick run inside", () => {
    expect(fencedCode("a\n", "ts")).toBe("```ts\na\n```\n");
    expect(fencedCode("x ```` y\n\n", null)).toBe("`````\nx ```` y\n`````\n");
  });
});

describe("the backlink index counts note embeds (notes store)", () => {
  beforeEach(async () => {
    resetSettingsStoreForTests();
    await startNotes(new MemoryBackend());
  });
  afterEach(() => resetNotesForTests());
  const settle = () => new Promise((r) => setTimeout(r, 20));

  it("lists the embedding note as a backlink of the embedded one", async () => {
    const a = await createNote();
    const b = await createNote();
    const { text, rev } = await getText(b);
    const fm = parseNote(text).source.frontmatter!;
    await saveText(b, fm.open + fm.yaml + fm.close + `# Beta\n\n![[${a}|Alpha]]\n`, rev);
    await settle();
    const links = backlinksOf(a);
    expect(links.map((l) => l.source)).toEqual([b]);
    expect(links[0]!.embed).toBe(true);
  });
});
