import { beforeEach, describe, expect, it } from "vitest";
import {
  createCompositionTracker,
  formatShortcut,
  isReservedChord,
  keyName,
  matchShortcut,
  parseShortcut,
  resolveBinding,
  resolveDeferredBinding,
  stepScale,
  type KeyBinding,
  type KeyLike,
} from "../src/commands/keymap";
import {
  activeKeyBindings,
  keyBindings,
  menuEntries,
  registerCommand,
  registerMenuItems,
  resetRegistryForTests,
  runCommand,
  shortcutSpecs,
} from "../src/commands/registry";
import { registerBuiltinCommands } from "../src/commands/builtin";
import { getCommand, isEnabled, listCommands } from "../src/commands/registry";
import { registerAiCommands } from "../src/ai/panel/commands";
import { registerSkillCommands } from "../src/ai/skills/commands";
import type { GateSource } from "../src/ai/gate";

const ev = (o: Partial<KeyLike> & { key: string }): KeyLike => ({
  code: "",
  altKey: false,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  ...o,
});

describe("parseShortcut / formatShortcut", () => {
  it("parses modifiers and a plus key", () => {
    expect(parseShortcut("Mod+Shift+/")).toMatchObject({ mod: true, shift: true, key: "/" });
    expect(parseShortcut("Mod++")).toMatchObject({ mod: true, key: "+" });
    expect(parseShortcut("?")).toMatchObject({ mod: false, key: "?" });
  });
  it("shows Cmd/Option on Mac and Ctrl/Alt elsewhere", () => {
    expect(formatShortcut("Mod+Alt+G", true)).toBe("Option+Cmd+G");
    expect(formatShortcut("Mod+Alt+G", false)).toBe("Ctrl+Alt+G");
    expect(formatShortcut("Mod+Shift+Z", true)).toBe("Shift+Cmd+Z");
    expect(formatShortcut("Mod+=", false)).toBe("Ctrl+=");
    expect(formatShortcut("PageDown", false)).toBe("PageDown");
  });
});

describe("keyName", () => {
  it("uses event.key first (AZERTY keeps the labelled letter)", () => {
    expect(keyName({ key: "a", code: "KeyQ", altKey: false })).toBe("a");
  });
  it("falls back to code for IME Process and hangul", () => {
    expect(keyName({ key: "Process", code: "KeyS", altKey: false })).toBe("s");
    expect(keyName({ key: "ㄴ", code: "KeyS", altKey: false })).toBe("s");
  });
  it("uses code for Alt combos (macOS Option types symbols)", () => {
    expect(keyName({ key: "ß", code: "KeyS", altKey: true })).toBe("s");
  });
});

describe("matchShortcut", () => {
  it("Mod is Ctrl off-Mac and Cmd on Mac, never both", () => {
    expect(matchShortcut(ev({ key: "b", ctrlKey: true }), "Mod+B", false)).toBe(true);
    expect(matchShortcut(ev({ key: "b", metaKey: true }), "Mod+B", false)).toBe(false);
    expect(matchShortcut(ev({ key: "b", metaKey: true }), "Mod+B", true)).toBe(true);
    expect(matchShortcut(ev({ key: "b", ctrlKey: true }), "Mod+B", true)).toBe(false);
  });
  it("requires exact shift/alt for letters", () => {
    expect(matchShortcut(ev({ key: "z", ctrlKey: true, shiftKey: true }), "Mod+Z", false)).toBe(
      false,
    );
    expect(
      matchShortcut(ev({ key: "Z", ctrlKey: true, shiftKey: true }), "Mod+Shift+Z", false),
    ).toBe(true);
  });
  it("'?' matches with Shift and Mod+= matches '+'", () => {
    expect(matchShortcut(ev({ key: "?", shiftKey: true, code: "Slash" }), "?", false)).toBe(true);
    expect(
      matchShortcut(ev({ key: "+", shiftKey: true, ctrlKey: true, code: "Equal" }), "Mod+=", false),
    ).toBe(true);
    expect(matchShortcut(ev({ key: "+", ctrlKey: true, code: "NumpadAdd" }), "Mod+=", false)).toBe(
      true,
    );
  });
  it("digits match by code (numpad too, shift-independent layouts)", () => {
    expect(matchShortcut(ev({ key: "0", code: "Numpad0", ctrlKey: true }), "Mod+0", false)).toBe(
      true,
    );
    expect(matchShortcut(ev({ key: "à", code: "Digit0", ctrlKey: true }), "Mod+0", false)).toBe(
      true,
    );
  });
  it("Korean IME: Process key with a code still matches Mod+S", () => {
    expect(matchShortcut(ev({ key: "Process", code: "KeyS", ctrlKey: true }), "Mod+S", false)).toBe(
      true,
    );
  });
  it("Alt combos use code", () => {
    expect(matchShortcut(ev({ key: "å", code: "KeyA", altKey: true }), "Alt+A", true)).toBe(true);
  });
});

describe("composition guard", () => {
  const binding: KeyBinding[] = [
    { id: "save", specs: ["Mod+S"] },
    { id: "help", specs: ["?"] },
    { id: "zoom", specs: ["Mod+="], capture: true },
  ];
  const ctx = (composition: ReturnType<typeof createCompositionTracker>, o = {}) => ({
    mac: false,
    phase: "bubble" as const,
    editable: false,
    dialogOpen: false,
    composition,
    ...o,
  });

  it("fires when not composing", () => {
    const c = createCompositionTracker();
    expect(resolveBinding(ev({ key: "s", ctrlKey: true }), binding, ctx(c))?.id).toBe("save");
  });
  it("ignores events with isComposing", () => {
    const c = createCompositionTracker();
    expect(
      resolveBinding(ev({ key: "s", ctrlKey: true, isComposing: true }), binding, ctx(c)),
    ).toBeNull();
  });
  it("ignores keyCode 229 (Safari commit keydown after compositionend)", () => {
    const c = createCompositionTracker();
    expect(
      resolveBinding(
        ev({ key: "Process", code: "KeyS", ctrlKey: true, keyCode: 229 }),
        binding,
        ctx(c),
      ),
    ).toBeNull();
  });
  it("ignores everything between compositionstart and compositionend, including capture bindings", () => {
    const c = createCompositionTracker();
    c.start();
    expect(resolveBinding(ev({ key: "s", ctrlKey: true }), binding, ctx(c))).toBeNull();
    expect(
      resolveBinding(ev({ key: "=", ctrlKey: true }), binding, ctx(c, { phase: "capture" })),
    ).toBeNull();
    c.end();
    expect(resolveBinding(ev({ key: "s", ctrlKey: true }), binding, ctx(c))?.id).toBe("save");
  });
  it("bare keys never fire in editable targets, modified ones do", () => {
    const c = createCompositionTracker();
    expect(
      resolveBinding(ev({ key: "?", shiftKey: true }), binding, ctx(c, { editable: true })),
    ).toBeNull();
    expect(
      resolveBinding(ev({ key: "s", ctrlKey: true }), binding, ctx(c, { editable: true }))?.id,
    ).toBe("save");
  });
  it("only capture bindings run in the capture phase and inside dialogs", () => {
    const c = createCompositionTracker();
    expect(resolveBinding(ev({ key: "=", ctrlKey: true }), binding, ctx(c))).toBeNull();
    expect(
      resolveBinding(
        ev({ key: "=", ctrlKey: true }),
        binding,
        ctx(c, { phase: "capture", dialogOpen: true }),
      )?.id,
    ).toBe("zoom");
    expect(
      resolveBinding(ev({ key: "s", ctrlKey: true }), binding, ctx(c, { dialogOpen: true })),
    ).toBeNull();
  });
  it("a Ctrl/Cmd capture binding pressed mid-composition is claimed for later, nothing else is", () => {
    const c = createCompositionTracker();
    const cap = (o = {}) => ctx(c, { phase: "capture", ...o });
    const ime = ev({ key: "Process", code: "Equal", ctrlKey: true, isComposing: true });
    expect(resolveDeferredBinding(ime, binding, cap())?.id).toBe("zoom");
    expect(resolveDeferredBinding(ime, binding, cap({ mac: true }))).toBeNull(); // Mac wants Cmd
    const macIme = ev({ key: "Process", code: "Equal", metaKey: true, keyCode: 229 });
    expect(resolveDeferredBinding(macIme, binding, cap({ mac: true }))?.id).toBe("zoom");
    expect(resolveDeferredBinding(ime, binding, ctx(c))).toBeNull(); // bubble phase
    // Not composing: the normal path handles it.
    expect(resolveDeferredBinding(ev({ key: "=", ctrlKey: true }), binding, cap())).toBeNull();
    // Bubble-only bindings and bare keys are never claimed while composing.
    c.start();
    expect(resolveDeferredBinding(ev({ key: "s", ctrlKey: true }), binding, cap())).toBeNull();
    expect(
      resolveDeferredBinding(ev({ key: "Process", code: "Equal" }), binding, cap()),
    ).toBeNull();
  });
});

describe("UI scale", () => {
  it("steps through listed sizes and stops at the ends", () => {
    expect(stepScale(1, 1)).toBe(1.1);
    expect(stepScale(1, -1)).toBe(0.9);
    expect(stepScale(2, 1)).toBe(2);
    expect(stepScale(0.9, -1)).toBe(0.9);
    expect(stepScale(1.2, 1)).toBe(1.25);
  });
});

const CHORD_OWNERS = new Set([
  "view.commandPalette",
  "view.quickOpen",
  "view.printAbsorb",
  "view.windowList",
]);

describe("registry and built-in commands", () => {
  beforeEach(() => resetRegistryForTests());

  it("no built-in shortcut uses a reserved chord (either platform)", () => {
    registerBuiltinCommands();
    for (const c of listCommands())
      for (const s of shortcutSpecs(c)) {
        if (CHORD_OWNERS.has(c.id)) continue; // reserved for exactly these commands
        expect(isReservedChord(s, false), `${c.id} ${s}`).toBe(false);
        expect(isReservedChord(s, true), `${c.id} ${s} (mac)`).toBe(false);
      }
  });
  it("Ctrl/Cmd+P is taken in a window without Print, and left to Print where it is registered", () => {
    registerBuiltinCommands();
    const absorb = getCommand("view.printAbsorb")!;
    expect(isEnabled(absorb)).toBe(true); // sidebar and group windows: the browser never prints the app
    expect(absorb.keyOnly).toBe(true); // never a dead "Print…" row in the palette (the demo has no Print)
    registerCommand({ id: "file.print", title: () => "Print", run: () => undefined });
    expect(isEnabled(absorb)).toBe(false); // the main window and note windows: Print binds the chord
  });
  it("with the AI gate open, AI and skills shortcuts neither collide nor use reserved chords", () => {
    const open: GateSource = { isAvailable: () => true, subscribe: () => () => undefined };
    registerBuiltinCommands();
    const base = listCommands().length;
    const offAi = registerAiCommands(open);
    const offSkills = registerSkillCommands(open);
    const aiCommands = listCommands().filter((c) => c.id.startsWith("ai."));
    expect(listCommands().length).toBeGreaterThan(base);
    expect(aiCommands.some((c) => shortcutSpecs(c).length > 0)).toBe(true);
    expect(aiCommands.some((c) => c.id === "ai.skills")).toBe(true);
    const chord = (id: string) => aiCommands.find((c) => c.id === id)?.shortcut;
    expect(chord("ai.acceptSuggestion")).toBe("Alt+Enter");
    expect(chord("ai.rejectSuggestion")).toBe("Escape");
    const seen = new Map<string, string>();
    for (const c of listCommands())
      for (const s of shortcutSpecs(c)) {
        if (CHORD_OWNERS.has(c.id)) continue;
        expect(isReservedChord(s, false), `${c.id} ${s}`).toBe(false);
        expect(isReservedChord(s, true), `${c.id} ${s} (mac)`).toBe(false);
        const k = JSON.stringify(parseShortcut(s));
        expect(seen.get(k), `${c.id} duplicates ${seen.get(k)}`).toBeUndefined();
        seen.set(k, c.id);
      }
    offAi();
    offSkills();
  });
  it("unregistering menu items removes only that call's entries; a second call does nothing", () => {
    registerCommand({ id: "a", title: () => "A", run: () => undefined });
    registerCommand({ id: "b", title: () => "B", run: () => undefined });
    const off1 = registerMenuItems("m", ["a", "-", "b"]);
    const off2 = registerMenuItems("m", ["a", "-", "b"]);
    off2();
    off2();
    expect(menuEntries("m").map((e) => e.command?.id ?? "-")).toEqual(["a", "-", "b"]);
    off1();
    expect(menuEntries("m")).toEqual([]);
  });
  it("reserved chord detection", () => {
    expect(isReservedChord("Ctrl+PageDown", false)).toBe(true);
    expect(isReservedChord("Mod+3", true)).toBe(true);
    expect(isReservedChord("Ctrl+Shift+4", false)).toBe(true);
    expect(isReservedChord("Mod+\\", false)).toBe(false);
  });
  it("built-in shortcuts do not collide with each other", () => {
    registerBuiltinCommands();
    const seen = new Map<string, string>();
    for (const c of listCommands())
      for (const s of shortcutSpecs(c)) {
        if (CHORD_OWNERS.has(c.id)) continue; // reserved for exactly these commands
        const k = JSON.stringify(parseShortcut(s));
        expect(seen.get(k), `${c.id} duplicates ${seen.get(k)}`).toBeUndefined();
        seen.set(k, c.id);
      }
  });
  it("menus: separators are never leading, doubled or trailing; unknown ids skipped", () => {
    registerCommand({ id: "a", title: () => "A", run: () => undefined });
    registerCommand({ id: "b", title: () => "B", run: () => undefined });
    registerMenuItems("m", ["-", "a", "-", "-", "nope", "b", "-"]);
    expect(menuEntries("m").map((e) => e.command?.id ?? "-")).toEqual(["a", "-", "b"]);
  });
  it("disabled commands do not run; displayOnly ones are not bound", async () => {
    let n = 0;
    registerCommand({
      id: "x",
      title: () => "X",
      run: () => {
        n++;
      },
      enabled: () => false,
      shortcut: "Mod+J",
    });
    registerCommand({
      id: "y",
      title: () => "Y",
      run: () => undefined,
      shortcut: "Mod+Z",
      displayOnly: true,
    });
    expect(await runCommand("x")).toBe(false);
    expect(n).toBe(0);
    expect(keyBindings().map((b) => b.id)).toEqual(["x"]);
  });
  it("a disabled command's key is not taken: it falls through to the page", () => {
    let shown = false;
    registerCommand({
      id: "ai.accept",
      title: () => "Accept",
      run: () => undefined,
      shortcut: "Alt+Enter",
      enabled: () => shown,
      fallThroughWhenDisabled: true,
    });
    const press = () => {
      const b = activeKeyBindings();
      return resolveBinding(ev({ key: "Enter", code: "Enter", altKey: true }), b, {
        mac: false,
        phase: "bubble",
        editable: true,
        dialogOpen: false,
        composition: createCompositionTracker(),
      });
    };
    expect(press()).toBeNull();
    shown = true;
    expect(press()?.id).toBe("ai.accept");
  });
  it("a disabled command that did not opt in still swallows its key", () => {
    registerCommand({
      id: "file.print",
      title: () => "Print",
      run: () => undefined,
      shortcut: "Mod+P",
      capture: true,
      enabled: () => false,
    });
    const b = activeKeyBindings();
    const hit = resolveBinding(ev({ key: "p", code: "KeyP", ctrlKey: true }), b, {
      mac: false,
      phase: "capture",
      editable: true,
      dialogOpen: false,
      composition: createCompositionTracker(),
    });
    expect(hit?.id).toBe("file.print");
  });
  it("a failing command does not throw", async () => {
    registerCommand({
      id: "boom",
      title: () => "B",
      run: () => {
        throw new Error("x");
      },
    });
    expect(await runCommand("boom")).toBe(false);
  });
});
