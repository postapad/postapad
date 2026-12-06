import { describe, expect, it } from "vitest";
import { previewBlocks } from "../src/board/excerpt";
import { toggleEmbedItem } from "../src/note-embed/toggle";

const A = "01JFD3Q8ZK7W2N5V9XGMRT4B6A";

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

const note = (body: string) => `---\nid: ${A}\n---\n${body}`;

describe("toggling inside a note embed box", () => {
  it("checks the nth box with the same text, in one save", async () => {
    const s = store({ [A]: note("- [ ] same\n- [ ] same\n") });
    const r = await toggleEmbedItem(
      {
        kind: "task",
        ordinal: 1,
        flatText: "- [ ] same\n- [ ] same\n",
        candidates: [A],
        labelNames: [],
        at: null,
      },
      s,
    );
    expect(r).toBe("ok");
    expect(s.texts[A]).toBe(note("- [ ] same\n- [x] same\n"));
    expect(s.saves).toBe(1);
  });

  it("resolves a label as a strikethrough and leaves a changed note alone", async () => {
    const s = store({ [A]: note("see [x] here\n") });
    const base = {
      kind: "label" as const,
      ordinal: 0,
      flatText: "see [x] here\n",
      candidates: [A],
      labelNames: ["x"],
      at: null,
    };
    expect(await toggleEmbedItem(base, s)).toBe("ok");
    expect(s.texts[A]).toBe(note("see ~~[x]~~ here\n"));
    // The box still shows the old text: the note no longer matches, so nothing is written.
    expect(await toggleEmbedItem(base, s)).toBe("stale");
    expect(s.saves).toBe(1);
  });

  it("falls through to the next note when the first does not hold the item", async () => {
    const B = "01JFD3Q8ZK7W2N5V9XGMRT4B6B";
    const s = store({ [A]: note("nothing\n"), [B]: note("- [ ] deep\n") });
    const r = await toggleEmbedItem(
      {
        kind: "task",
        ordinal: 0,
        flatText: "- [ ] deep\n",
        candidates: [A, B],
        labelNames: [],
        at: null,
      },
      s,
    );
    expect(r).toBe("ok");
    expect(s.texts[B]).toBe(note("- [x] deep\n"));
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
