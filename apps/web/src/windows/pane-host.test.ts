// Only the tab that holds the vault lock hosts a pane window: another tab never answers it, and a tab that takes the
// lock later finds the open window and hosts it from then on.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createPaneHost,
  paneHostingChanged,
  setPaneHostCheck,
  type PaneHost,
  type PaneHostSpec,
} from "./pane-host";

const LOCK = "postapad:test-pane";

function fakeLocks(held: boolean) {
  return {
    query: () => Promise.resolve({ held: held ? [{ name: LOCK }] : [] }),
    // The window keeps its lock for the whole test: a request never ends.
    request: () => new Promise<void>(() => undefined),
  };
}

function spec(found: (h: PaneHost) => void, absent: () => void) {
  const s = {
    lockName: () => LOCK,
    windowName: () => "pane",
    url: () => "about:blank",
    size: { w: 100, h: 100 },
    onOpen: vi.fn(),
    onEnded: vi.fn(),
    onClosedByWindow: vi.fn(),
    onAbsentAtStart: vi.fn(absent),
    onFoundAtStart: vi.fn(found),
    isOpen: () => false,
    postGone: vi.fn(),
  } satisfies PaneHostSpec;
  return s;
}

let hosting = false;
beforeEach(() => {
  hosting = false;
  setPaneHostCheck(() => hosting);
  vi.stubGlobal("window", { addEventListener: () => undefined });
});
afterEach(() => {
  setPaneHostCheck(() => true);
  vi.unstubAllGlobals();
});

describe("pane host", () => {
  it("a tab without the vault lock neither looks for the window nor answers its hello", async () => {
    vi.stubGlobal("navigator", { locks: fakeLocks(true) });
    let found!: () => void;
    const seen = new Promise<void>((r) => (found = r));
    const s = spec(
      (h) => {
        h.follow();
        found();
      },
      () => undefined,
    );
    const host = createPaneHost(s);
    host.start();
    host.hello();
    host.follow();
    expect(s.onFoundAtStart).not.toHaveBeenCalled();
    expect(s.onAbsentAtStart).not.toHaveBeenCalled();
    expect(s.onOpen).not.toHaveBeenCalled();

    // This tab takes the vault lock: it finds the open window and hosts it.
    hosting = true;
    paneHostingChanged();
    await seen;
    expect(s.onFoundAtStart).toHaveBeenCalledTimes(1);
    expect(s.onOpen).toHaveBeenCalledTimes(1);
    host.hello();
    expect(s.onOpen).toHaveBeenCalledTimes(2);
    paneHostingChanged(); // looked up once only
    expect(s.onFoundAtStart).toHaveBeenCalledTimes(1);
    host.reset();
  });

  it("the hosting tab looks for the window at start", async () => {
    hosting = true;
    vi.stubGlobal("navigator", { locks: fakeLocks(false) });
    let absent!: () => void;
    const seen = new Promise<void>((r) => (absent = r));
    const s = spec(
      () => undefined,
      () => absent(),
    );
    const host = createPaneHost(s);
    host.start();
    await seen;
    expect(s.onAbsentAtStart).toHaveBeenCalledTimes(1);
    expect(s.onFoundAtStart).not.toHaveBeenCalled();
    host.reset();
  });
});
