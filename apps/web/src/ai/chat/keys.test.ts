import { describe, expect, it } from "vitest";
import { composerKey, type ComposerKeyEvent } from "./keys";

/* eslint-disable @typescript-eslint/no-deprecated -- keyCode 229 is the IME signal under test */
const ev = (o: Partial<ComposerKeyEvent>): ComposerKeyEvent => ({
  key: "Enter",
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  isComposing: false,
  keyCode: 13,
  ...o,
});

describe("composerKey", () => {
  it("sends on Enter, Ctrl+Enter and Cmd+Enter", () => {
    expect(composerKey(ev({}))).toBe("send");
    expect(composerKey(ev({ ctrlKey: true }))).toBe("send");
    expect(composerKey(ev({ metaKey: true }))).toBe("send");
  });
  it("leaves Shift+Enter to the browser", () => {
    expect(composerKey(ev({ shiftKey: true }))).toBe("newline");
  });
  it("never sends while an IME composes (isComposing or keyCode 229)", () => {
    expect(composerKey(ev({ isComposing: true }))).toBeNull();
    expect(composerKey(ev({ keyCode: 229 }))).toBeNull();
    expect(composerKey(ev({ isComposing: true, ctrlKey: true }))).toBeNull();
  });
  it("ignores other keys and Alt+Enter", () => {
    expect(composerKey(ev({ key: "a", keyCode: 65 }))).toBeNull();
    expect(composerKey(ev({ altKey: true }))).toBeNull();
  });
});
