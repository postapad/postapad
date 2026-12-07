import { beforeEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { searchExtension, searchPhrases, KEPT_SEARCH_KEYS } from "../src/editor/search-extension";
import { onNoteSearchFocus, requestNoteSearchFocus } from "../src/notes/search-focus";
import { isReservedChord, matchShortcut, type KeyLike } from "../src/commands/keymap";
import {
  resetRegistryForTests,
  shortcutSpecs,
  listCommands,
  activeKeyBindings,
} from "../src/commands/registry";
import { registerWindowCommands } from "../src/windows/commands";

const ev = (o: Partial<KeyLike>): KeyLike => ({
  key: "",
  code: "",
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...o,
});

describe("find in note (Ctrl/Cmd+F)", () => {
  const state = EditorState.create({ extensions: searchExtension() });
  const keys = state
    .facet(keymap)
    .flat()
    .map((b) => b.key);

  it("binds find, find next/previous and Esc, and leaves Ctrl+D to the app", () => {
    for (const k of KEPT_SEARCH_KEYS) expect(keys).toContain(k);
    expect(keys).not.toContain("Mod-d");
    expect(keys).not.toContain("Mod-Shift-l");
  });
  it("words the panel through t(): every CodeMirror phrase has an entry", () => {
    const phrases = searchPhrases();
    expect(Object.keys(phrases)).toEqual(
      expect.arrayContaining(["Find", "Replace", "next", "previous", "replace all", "close"]),
    );
    for (const [en, shown] of Object.entries(phrases)) expect(state.phrase(en)).toBe(shown);
  });
  it("is listed in the shortcut table as Mod+F, and the app keeps Mod+G free for the editor", () => {
    expect(isReservedChord("Mod+F", false)).toBe(false);
    expect(isReservedChord("Ctrl+G", false)).toBe(true);
  });
});

describe("search all notes focus request", () => {
  it("answers a request made before the search box exists, once, and later ones at once", () => {
    requestNoteSearchFocus();
    let n = 0;
    const off = onNoteSearchFocus(() => n++);
    expect(n).toBe(1);
    requestNoteSearchFocus();
    expect(n).toBe(2);
    off();
    requestNoteSearchFocus(); // nobody listens: waits
    let m = 0;
    const off2 = onNoteSearchFocus(() => m++);
    expect(m).toBe(1);
    off2();
  });
});

describe("window shortcuts", () => {
  beforeEach(() => resetRegistryForTests());
  it("Ctrl/Cmd+D moves the note to its own window", () => {
    registerWindowCommands();
    expect(shortcutSpecs(listCommands().find((c) => c.id === "window.detach")!)).toEqual(["Mod+D"]);
    expect(activeKeyBindings().some((b) => b.id === "window.detach")).toBe(true);
    expect(matchShortcut(ev({ key: "d", code: "KeyD", ctrlKey: true }), "Mod+D", false)).toBe(true);
    expect(matchShortcut(ev({ key: "d", code: "KeyD", metaKey: true }), "Mod+D", true)).toBe(true);
  });
  it("new note chords stay apart: Ctrl+N, Ctrl+Alt+N, Ctrl+Shift+F", () => {
    const ctrlN = ev({ key: "n", code: "KeyN", ctrlKey: true });
    const ctrlAltN = ev({ key: "n", code: "KeyN", ctrlKey: true, altKey: true });
    expect(matchShortcut(ctrlN, "Mod+N", false)).toBe(true);
    expect(matchShortcut(ctrlN, "Mod+Alt+N", false)).toBe(false);
    expect(matchShortcut(ctrlAltN, "Mod+Alt+N", false)).toBe(true);
    expect(matchShortcut(ctrlAltN, "Mod+N", false)).toBe(false);
    const find = ev({ key: "F", code: "KeyF", ctrlKey: true, shiftKey: true });
    expect(matchShortcut(find, "Mod+Shift+F", false)).toBe(true);
    expect(matchShortcut(find, "Mod+F", false)).toBe(false);
    // Korean layout: the key is a Hangul letter, the code still says F
    expect(
      matchShortcut(
        ev({ key: "ㄹ", code: "KeyF", ctrlKey: true, shiftKey: true }),
        "Mod+Shift+F",
        false,
      ),
    ).toBe(true);
  });
});
