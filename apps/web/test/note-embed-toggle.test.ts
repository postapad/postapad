import { createFlattenVault, flattenNote, type FlattenNote, type Ulid } from "@postapad/core";
import { describe, expect, it } from "vitest";
import { previewBlocks } from "../src/board/excerpt";
import { markOrigins, toggleEmbedItem } from "../src/note-embed/toggle";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6A";
const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6B";

/** An in-memory store with the two calls the write-back needs. */
function store(texts: Record<string, string>) {
  const revs: Record<string, number> = {};
  let saves = 0;
  return {
    texts,
    get saves() {
      return saves;
    },
    getText: (id: string) => Promise.resolve({ text: texts[id]!, rev: String(revs[id] ?? 0) }),
    saveText: (id: string, text: string, rev: string) => {
      if (rev !== String(revs[id] ?? 0)) return Promise.reject(new Error("rev"));
      texts[id] = text;
      revs[id] = (revs[id] ?? 0) + 1;
      saves++;
      return Promise.resolve(String(revs[id]));
    },
  };
}

const noteOf = (id: string, body: string) => `---\nid: ${id}\n---\n${body}`;
const note = (body: string) => noteOf(A, body);

/** What the box draws for `source`, with origin marks, from the given notes (id -> body). */
function boxOf(source: string, bodies: Record<string, string>, names: string[] = []): string {
  const notes: FlattenNote[] = Object.entries(bodies).map(([id, body]) => ({
    key: id,
    id: id as Ulid,
    trashed: false,
    code: false,
    body: markOrigins(id, body, names),
  }));
  notes.push({ key: "ROOT", id: null, trashed: false, code: false, body: source });
  return flattenNote("ROOT", createFlattenVault(notes)).text;
}

const req = (markedText: string, ordinal: number, kind: "task" | "label" = "task") => ({
  kind,
  ordinal,
  markedText,
  labelNames: kind === "label" ? ["x"] : [],
  at: null,
});

describe("toggling inside a note embed box", () => {
  it("checks the clicked box among boxes with the same text, in one save", async () => {
    const body = "- [ ] same\n- [ ] same\n";
    const s = store({ [A]: note(body) });
    const marked = boxOf(`![[${A}]]`, { [A]: body });
    expect(await toggleEmbedItem(req(marked, 1), s)).toBe("ok");
    expect(s.texts[A]).toBe(note("- [ ] same\n- [x] same\n"));
    expect(s.saves).toBe(1);
  });

  it("toggles the item inside the embedded section, not an identical one above it", async () => {
    const body = "# Week 1\n- [ ] review\n# Week 2\n- [ ] review\n";
    const s = store({ [A]: note(body) });
    const marked = boxOf(`![[${A}#Week 2]]`, { [A]: body });
    expect(await toggleEmbedItem(req(marked, 0), s)).toBe("ok");
    expect(s.texts[A]).toBe(note("# Week 1\n- [ ] review\n# Week 2\n- [x] review\n"));
  });

  it("toggles the item of a nested embed, not an identical one in the outer note", async () => {
    const outer = `- [ ] review\n\n![[${B}]]\n`;
    const s = store({ [A]: note(outer), [B]: noteOf(B, "- [ ] review\n") });
    const marked = boxOf(`![[${A}]]`, { [A]: outer, [B]: "- [ ] review\n" });
    expect(await toggleEmbedItem(req(marked, 1), s)).toBe("ok");
    expect(s.texts[B]).toBe(noteOf(B, "- [x] review\n"));
    expect(s.texts[A]).toBe(note(outer));
  });

  it("resolves a label as a strikethrough and leaves a changed note alone", async () => {
    const s = store({ [A]: note("see [x] here\n") });
    const marked = boxOf(`![[${A}]]`, { [A]: "see [x] here\n" }, ["x"]);
    expect(await toggleEmbedItem(req(marked, 0, "label"), s)).toBe("ok");
    expect(s.texts[A]).toBe(note("see ~~[x]~~ here\n"));
    // The box still shows the old text: the note no longer matches, so nothing is written.
    expect(await toggleEmbedItem(req(marked, 0, "label"), s)).toBe("stale");
    expect(s.saves).toBe(1);
  });

  it("refuses when the item has no origin mark", async () => {
    const s = store({ [A]: note("- [ ] a\n") });
    expect(await toggleEmbedItem(req("- [ ] a\n", 0), s)).toBe("stale");
    expect(s.saves).toBe(0);
  });
});

describe("a note embed line in a sticker preview", () => {
  it("is one embed block with the written caption", () => {
    const blocks = previewBlocks(`intro\n![[${A}|Plan]]\nafter\n`, "T");
    expect(blocks.map((b) => b.kind)).toEqual(["text", "embed", "text"]);
    expect(blocks[1]).toMatchObject({ embed: `![[${A}|Plan]]`, runs: [{ text: "Plan" }] });
  });
  it("is not one when the line has other text", () => {
    expect(previewBlocks(`see ![[${A}]] here\n`, "T").map((b) => b.kind)).toEqual(["text"]);
  });
});
