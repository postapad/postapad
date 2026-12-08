import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installShortcutLayer } from "../src/commands/listener";
import { registerCommand, resetRegistryForTests } from "../src/commands/registry";
import { dispatchForwardedKey, frameHasKeyboard } from "../src/plugins/sandbox/keys";

// A forwarded key stands for a key typed in the plugin's frame: it is replayed only while that frame has the keyboard,
// and never reaches a command marked noForward.

class FakeKeyboardEvent {
  defaultPrevented = false;
  isComposing = false;
  keyCode = 0;
  target: unknown = null;
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
  constructor(_type: string, init: Record<string, unknown>) {
    this.key = typeof init.key === "string" ? init.key : "";
    this.code = typeof init.code === "string" ? init.code : "";
    this.ctrlKey = init.ctrlKey === true;
    this.altKey = init.altKey === true;
    this.shiftKey = init.shiftKey === true;
    this.metaKey = init.metaKey === true;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {
    // not needed by the shortcut layer under test
  }
  getModifierState(): boolean {
    return false;
  }
}

interface FakeFrame {
  isConnected: boolean;
  hidden: boolean;
  ownerDocument: { activeElement: unknown; hasFocus(): boolean };
  dispatchEvent(e: unknown): boolean;
}

function setup() {
  const listeners: { type: string; fn: (e: unknown) => void; capture: boolean }[] = [];
  const win = {
    document: { querySelector: () => null },
    addEventListener: (type: string, fn: (e: unknown) => void, capture?: boolean) =>
      listeners.push({ type, fn, capture: capture === true }),
    removeEventListener: () => undefined,
  };
  const off = installShortcutLayer(win as unknown as Window);
  const doc = { activeElement: null as unknown, hasFocus: () => true };
  const frame: FakeFrame = {
    isConnected: true,
    hidden: false,
    ownerDocument: doc,
    dispatchEvent: (e) => {
      for (const l of listeners.filter((x) => x.type === "keydown" && x.capture)) l.fn(e);
      for (const l of listeners.filter((x) => x.type === "keydown" && !x.capture)) l.fn(e);
      return true;
    },
  };
  doc.activeElement = frame;
  return { frame, doc, off };
}

const altJ = {
  key: "j",
  code: "KeyJ",
  ctrlKey: false,
  altKey: true,
  shiftKey: false,
  metaKey: false,
};
const altK = {
  key: "k",
  code: "KeyK",
  ctrlKey: false,
  altKey: true,
  shiftKey: false,
  metaKey: false,
};
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("plugin forwarded keys", () => {
  const ran: string[] = [];
  beforeEach(() => {
    ran.length = 0;
    vi.stubGlobal("KeyboardEvent", FakeKeyboardEvent);
    resetRegistryForTests();
    registerCommand({
      id: "t.plain",
      title: () => "plain",
      shortcut: "Alt+J",
      run: () => void ran.push("plain"),
    });
    registerCommand({
      id: "t.writes",
      title: () => "writes",
      shortcut: "Alt+K",
      noForward: true,
      run: () => void ran.push("writes"),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetRegistryForTests();
  });

  it("replays a key only while the frame is the focused element of a focused window", async () => {
    const { frame, doc, off } = setup();
    expect(dispatchForwardedKey(frame as unknown as HTMLElement, altJ)).toBe(true);
    await flush();
    expect(ran).toEqual(["plain"]);

    doc.activeElement = null; // the user is somewhere else in the app
    expect(frameHasKeyboard(frame as unknown as HTMLElement)).toBe(false);
    expect(dispatchForwardedKey(frame as unknown as HTMLElement, altJ)).toBe(false);

    doc.activeElement = frame;
    doc.hasFocus = () => false; // the whole window is in the background
    expect(dispatchForwardedKey(frame as unknown as HTMLElement, altJ)).toBe(false);
    await flush();
    expect(ran).toEqual(["plain"]);
    off();
  });

  it("never replays into a hidden frame (the background frame of a plugin)", async () => {
    const { frame, off } = setup();
    frame.hidden = true;
    expect(dispatchForwardedKey(frame as unknown as HTMLElement, altJ)).toBe(false);
    frame.hidden = false;
    frame.isConnected = false;
    expect(dispatchForwardedKey(frame as unknown as HTMLElement, altJ)).toBe(false);
    await flush();
    expect(ran).toEqual([]);
    off();
  });

  it("does not run a noForward command from a forwarded key, but does from a typed one", async () => {
    const { frame, off } = setup();
    expect(dispatchForwardedKey(frame as unknown as HTMLElement, altK)).toBe(true);
    await flush();
    expect(ran).toEqual([]);

    // The same chord typed in the app itself still works: it is not a forwarded event.
    const typed = new FakeKeyboardEvent("keydown", altK);
    frame.dispatchEvent(typed);
    await flush();
    expect(ran).toEqual(["writes"]);
    off();
  });
});
