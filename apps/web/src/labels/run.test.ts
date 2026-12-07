// Local label commands never overwrite an invalid `labels` value and build on text typed just before.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend, parseNote } from "@postapad/core";

const m = vi.hoisted(() => ({
  showToast: vi.fn(),
  defs: [] as { name: string; color: string }[],
}));

vi.mock("../shell/toast", () => ({ showToast: m.showToast }));
vi.mock("./store", () => ({
  getLabelDefs: () => m.defs,
  setLabelDefs: (next: { name: string; color: string }[]) => {
    m.defs = [...next];
    return Promise.resolve(true);
  },
}));

import { addBeforeChange, resetNotesForTests, saveText, startNotes } from "../notes/store";
import { demoteLabel, makeLabel, removeLocalLabel } from "./run";

const ID = "01JFE5K0C4M7N2P8Q3R6S9T1VY";
const INVALID = `---\nid: ${ID}\nlabels: [draft, 3]\npostapad: 1\n---\n[draft] body\n`;

let backend: MemoryBackend;
beforeEach(() => {
  backend = new MemoryBackend();
  m.showToast.mockClear();
  m.defs = [{ name: "todo", color: "gray" }];
});
afterEach(async () => {
  await resetNotesForTests();
});

describe("local labels with an invalid labels value", () => {
  it("make label in this note: refuses with a toast and writes nothing", async () => {
    await backend.create(INVALID);
    await startNotes(backend);
    expect(await makeLabel("draft", "note", ID)).toBe(false);
    expect((await backend.read(ID)).text).toBe(INVALID);
    expect(m.showToast).toHaveBeenCalledTimes(1);
  });

  it("demote: keeps the global definition and the note unchanged", async () => {
    await backend.create(INVALID);
    await startNotes(backend);
    expect(await demoteLabel("todo", ID)).toBe(false);
    expect((await backend.read(ID)).text).toBe(INVALID);
    expect(m.defs.map((d) => d.name)).toEqual(["todo"]);
    expect(m.showToast).toHaveBeenCalledTimes(1);
  });

  it("remove: never drops the invalid value", async () => {
    await backend.create(INVALID);
    await startNotes(backend);
    expect(await removeLocalLabel("draft", ID)).toBe(false);
    expect((await backend.read(ID)).text).toBe(INVALID);
  });
});

describe("local labels on a valid note", () => {
  it("adds to the existing list and demotes the definition", async () => {
    await backend.create(`---\nid: ${ID}\nlabels: [draft]\n---\nbody\n`);
    await startNotes(backend);
    expect(await demoteLabel("todo", ID)).toBe(true);
    expect(parseNote((await backend.read(ID)).text).metadata.known.labels).toEqual([
      "draft",
      "todo",
    ]);
    expect(m.defs).toEqual([]);
    expect(m.showToast).not.toHaveBeenCalled();
  });

  it("builds on a pending edit of the note instead of the stored text", async () => {
    await backend.create(`---\nid: ${ID}\n---\nbody\n`);
    await startNotes(backend);
    // The editor still holds text that adds `labels: [draft]`; it is saved when the action settles the note.
    const pending = `---\nid: ${ID}\nlabels: [draft]\n---\nbody typed just now\n`;
    const off = addBeforeChange(async (id) => {
      if (id === ID && (await backend.read(ID)).text !== pending) await saveText(ID, pending);
    });
    expect(await makeLabel("idea", "note", ID)).toBe(true);
    off();
    const text = (await backend.read(ID)).text;
    expect(text).toContain("body typed just now");
    expect(parseNote(text).metadata.known.labels).toEqual(["draft", "idea"]);
  });
});
