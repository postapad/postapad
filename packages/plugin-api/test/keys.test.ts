import { describe, expect, it } from "vitest";
import { checkPluginEvent, isModifierKey, keyToForward, type KeyEventLike } from "../src/index";

const key = (over: Partial<KeyEventLike>): KeyEventLike => ({
  key: "a",
  code: "KeyA",
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...over,
});

describe("keyToForward", () => {
  it("forwards shortcuts with Ctrl, Alt or Meta, Escape and function keys", () => {
    expect(keyToForward(key({ key: "k", code: "KeyK", ctrlKey: true }))).toEqual({
      key: "k",
      code: "KeyK",
      ctrlKey: true,
      altKey: false,
      shiftKey: false,
      metaKey: false,
    });
    expect(keyToForward(key({ key: "ArrowUp", code: "ArrowUp", altKey: true }))).not.toBeNull();
    expect(keyToForward(key({ key: "p", code: "KeyP", metaKey: true }))).not.toBeNull();
    expect(keyToForward(key({ key: "Escape", code: "Escape" }))).not.toBeNull();
    expect(keyToForward(key({ key: "F5", code: "F5" }))).not.toBeNull();
  });

  it("keeps plain typing, Shift-only keys and F13+ in the frame", () => {
    expect(keyToForward(key({}))).toBeNull();
    expect(keyToForward(key({ key: "A", shiftKey: true }))).toBeNull();
    expect(keyToForward(key({ key: "Enter", code: "Enter" }))).toBeNull();
    expect(keyToForward(key({ key: "F13", code: "F13" }))).toBeNull();
  });

  it("never forwards a bare modifier", () => {
    for (const k of ["Control", "Alt", "Meta", "Shift", "AltGraph"]) {
      expect(isModifierKey(k)).toBe(true);
      expect(keyToForward(key({ key: k, code: `${k}Left`, ctrlKey: k === "Control" }))).toBeNull();
    }
  });

  it("never forwards a keydown of an open IME composition", () => {
    expect(keyToForward(key({ key: "k", ctrlKey: true, isComposing: true }))).toBeNull();
    expect(keyToForward(key({ key: "Process", ctrlKey: true, keyCode: 229 }))).toBeNull();
    expect(keyToForward(key({ key: "Escape", keyCode: 229 }))).toBeNull();
  });

  it("produces data the host accepts as a keys.forward event", () => {
    const k = keyToForward(key({ key: "s", code: "KeyS", ctrlKey: true }));
    expect(checkPluginEvent("keys.forward", k)).toBeNull();
  });
});
