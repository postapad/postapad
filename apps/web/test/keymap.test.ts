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
  keyBindings,
  menuEntries,
  registerCommand,
  registerMenuItems,
  resetRegistryForTests,
  runCommand,
  shortcutSpecs,
} from "../src/commands/registry";
import { registerBuiltinCommands } from "../src/commands/builtin";
import { listCommands } from "../src/commands/registry";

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

describe("registry and built-in commands", () => {
  beforeEach(() => resetRegistryForTests());

  it("no built-in shortcut uses a reserved chord (either platform)", () => {
    registerBuiltinCommands();
    for (const c of listCommands())
      for (const s of shortcutSpecs(c)) {
        if (c.id === "view.commandPalette") continue; // Mod+K is reserved for exactly this command
        expect(isReservedChord(s, false), `${c.id} ${s}`).toBe(false);
        expect(isReservedChord(s, true), `${c.id} ${s} (mac)`).toBe(false);
      }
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
        if (c.id === "view.commandPalette") continue; // Mod+K is reserved for exactly this command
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
