import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryBackend, NOTE_COLORS, NOTE_SHAPES, createNoteText, ulid } from "@postapad/core";
import {
  createNote,
  getText,
  resetNotesForTests,
  selectedEntry,
  setNoteStyle,
  setPinned,
  setPinnedOnly,
  startNotes,
  visibleNotes,
} from "../src/notes/store";
import { resetSettingsStoreForTests } from "../src/settings/store";
import { hasCustomStyle, styleLabel } from "../src/note-style/names";
import { resetRegistryForTests, getCommand, isEnabled } from "../src/commands/registry";
import { registerNoteCommands } from "../src/notes/commands";
import { registerNoteStyleCommands } from "../src/note-style/commands";

beforeEach(async () => {
  resetSettingsStoreForTests();
  await startNotes(new MemoryBackend());
});
afterEach(() => resetNotesForTests());

const withoutUpdated = (text: string) => text.replace(/^updated: .*\n/m, "");

describe("note style writes", () => {
  it("sets colour and shape in one write, and removes the keys for the defaults", async () => {
    const id = await createNote();
    expect(selectedEntry()).toMatchObject({ color: "yellow", shape: "square" });
    const before = (await getText(id)).text;
    await setNoteStyle(id, { color: "teal", shape: "circle" });
    const styled = (await getText(id)).text;
    expect(styled).toContain("color: teal\n");
    expect(styled).toContain("shape: circle\n");
    expect(selectedEntry()).toMatchObject({ color: "teal", shape: "circle" });
    await setNoteStyle(id, { color: "yellow", shape: "square" });
    expect(withoutUpdated((await getText(id)).text)).toBe(withoutUpdated(before));
  });

  it("leaves the other key alone and writes nothing for an unchanged value", async () => {
    const id = await createNote();
    await setNoteStyle(id, { color: "red" });
    const one = (await getText(id)).text;
    expect(one).not.toContain("shape:");
    await setNoteStyle(id, { color: "red" });
    expect((await getText(id)).text).toBe(one);
  });

  it("shows an unknown stored name as the default", async () => {
    const id = ulid();
    const b = new MemoryBackend();
    await b.create(
      createNoteText(
        {
          id,
          created: "2026-01-01T00:00:00Z",
          updated: "2026-01-01T00:00:00Z",
          color: "chartreuse",
        },
        "x",
      ),
    );
    await resetNotesForTests();
    await startNotes(b);
    expect(visibleNotes()[0]).toMatchObject({ color: "yellow", shape: "square" });
  });
});

describe("pinned filter", () => {
  it("lists only pinned notes while on", async () => {
    const a = await createNote();
    await createNote();
    await setPinned(a, true);
    expect(visibleNotes()).toHaveLength(2);
    setPinnedOnly(true);
    expect(visibleNotes().map((e) => e.id)).toEqual([a]);
    setPinnedOnly(false);
    expect(visibleNotes()).toHaveLength(2);
  });
});

describe("badge helpers", () => {
  it("only non-default styles get a badge, and the label names both parts", () => {
    expect(hasCustomStyle({ color: "yellow", shape: "square" })).toBe(false);
    expect(hasCustomStyle({ color: "blue", shape: "square" })).toBe(true);
    expect(hasCustomStyle({ color: "yellow", shape: "circle" })).toBe(true);
    expect(styleLabel({ color: "teal", shape: "circle" })).toBe("Teal, Circle");
  });
});

describe("commands", () => {
  it("registers one command per colour and shape; the current value is not offered", async () => {
    resetRegistryForTests();
    registerNoteCommands();
    registerNoteStyleCommands();
    for (const c of NOTE_COLORS) expect(getCommand(`note.color.${c}`)).toBeDefined();
    for (const s of NOTE_SHAPES) expect(getCommand(`note.shape.${s}`)).toBeDefined();
    await createNote();
    expect(isEnabled(getCommand("note.color.yellow")!)).toBe(false);
    expect(isEnabled(getCommand("note.color.red")!)).toBe(true);
    await getCommand("note.color.red")!.run();
    expect(selectedEntry()!.color).toBe("red");
    expect(isEnabled(getCommand("note.color.red")!)).toBe(false);
  });
});
