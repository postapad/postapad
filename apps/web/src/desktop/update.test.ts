import { beforeEach, describe, expect, it } from "vitest";
import type { UpdateState as ShellUpdateState, WebLayerState } from "@postapad/core";
import type { DesktopApi } from "../platform";
import { fakeDesktop, IDLE_WEB_STATE } from "./fake-api";
import { registerBeforeReload } from "../update/check";
import {
  listenForPrepare,
  loadDesktopRelease,
  reportBootFailed,
  reportBooted,
  START_CHECKED_KEY,
  startDesktopUpdates,
} from "./update";
import { getUpdateActions, getUpdateState, setUpdateState } from "../update/state";

function memoryStore(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, v),
  };
}

function setup() {
  const f = fakeDesktop();
  const calls = { check: 0, download: 0 };
  let push: (s: ShellUpdateState) => void = () => undefined;
  const api: DesktopApi = {
    ...f.api,
    info: () =>
      Promise.resolve({
        shell: "0.3.0",
        web: "0.77.0",
        sidecar: null,
        sidecarApi: null,
        electron: "45",
        os: "windows",
        arch: "x64",
      }),
    update: {
      check: () => {
        calls.check++;
        push({ state: "checking" });
        push({ state: "none" });
        return Promise.resolve();
      },
      download: () => {
        calls.download++;
        return Promise.resolve();
      },
      install: () => Promise.reject(new Error("unsupported")),
      onState: (cb) => {
        push = cb;
        return () => undefined;
      },
    },
  };
  return { api, calls, push: (s: ShellUpdateState) => push(s) };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("desktop installer updates", () => {
  beforeEach(() => {
    setUpdateState({ dialogOpen: false, shell: null, lastChecked: null });
  });

  it("sends no request at start while the setting is off", async () => {
    const h = setup();
    startDesktopUpdates(h.api, { checkOnStart: false, session: memoryStore() });
    await tick();
    expect(h.calls.check).toBe(0);
    expect(getUpdateState().shell?.current).toBe("0.3.0");
    expect(getUpdateState().phase).toBe("idle"); // the web section is not touched
    expect(getUpdateState().dialogOpen).toBe(false);
  });

  it("checks once per window session at start when the setting is on, without opening the dialog", async () => {
    const h = setup();
    const session = memoryStore();
    startDesktopUpdates(h.api, { checkOnStart: true, session });
    await tick();
    expect(h.calls.check).toBe(1);
    expect(session.getItem(START_CHECKED_KEY)).toBe("1");
    expect(getUpdateState().shell?.phase).toBe("current");
    expect(getUpdateState().dialogOpen).toBe(false);
    // A reload of the same window (vault switch) does not ask again.
    startDesktopUpdates(h.api, { checkOnStart: true, session });
    await tick();
    expect(h.calls.check).toBe(1);
  });

  it("Check for updates opens the dialog and shows the shell's answer", async () => {
    const h = setup();
    startDesktopUpdates(h.api, { checkOnStart: false, session: memoryStore() });
    await getUpdateActions()?.check();
    expect(h.calls.check).toBe(1);
    expect(getUpdateState()).toMatchObject({ dialogOpen: true, shell: { phase: "current" } });
  });

  it("shows an offered release with its notes; the primary action opens the release page", async () => {
    const h = setup();
    startDesktopUpdates(h.api, { checkOnStart: false, session: memoryStore() });
    h.push({
      state: "available",
      version: "0.4.0",
      notes: "Fixes <b>things</b>",
      notesUrl: "https://github.com/postapad/postapad/releases/tag/v0.4.0",
    });
    expect(getUpdateState().shell).toMatchObject({
      phase: "available",
      next: "0.4.0",
      notes: "Fixes <b>things</b>",
    });
    await getUpdateActions()?.apply();
    expect(h.calls.download).toBe(1);
    // While an update is offered, Check only reopens the dialog.
    await getUpdateActions()?.check();
    expect(h.calls.check).toBe(0);
  });

  it("maps a disabled build and a failed check, and ignores malformed states", () => {
    const h = setup();
    startDesktopUpdates(h.api, { checkOnStart: false, session: memoryStore() });
    h.push({ state: "disabled" });
    expect(getUpdateState().shell?.phase).toBe("unsupported");
    h.push({ state: "error", message: "network", releasesUrl: "https://github.com/" });
    expect(getUpdateState().shell?.phase).toBe("error");
    h.push(null as unknown as ShellUpdateState);
    h.push({ state: "available" } as unknown as ShellUpdateState);
    expect(getUpdateState().shell?.phase).toBe("error");
  });

  it("moves Last checked only on an answer from the server, not on a failed check", () => {
    const h = setup();
    startDesktopUpdates(h.api, { checkOnStart: false, session: memoryStore() });
    h.push({ state: "error", message: "network", releasesUrl: "https://github.com/" });
    expect(getUpdateState().lastChecked).toBeNull();
    h.push({ state: "none" });
    expect(getUpdateState().lastChecked).not.toBeNull();
  });

  it("reads the size of the running web layer from its own release.json, only for the same build", async () => {
    const metas: Record<string, string> = {
      "postapad-version": "0.94.0",
      "postapad-commit": "abcdef0123456",
      "postapad-built": "2026-12-06T10:00:00Z",
    };
    const doc = {
      querySelector: (sel: string) => {
        const name = /name="([^"]+)"/.exec(sel)?.[1] ?? "";
        return name in metas ? { getAttribute: () => metas[name] } : null;
      },
    } as unknown as Document;
    setUpdateState({ currentMeta: { commit: "", built: "", size: null } });
    const release = (commit: string) => () =>
      Promise.resolve({ version: "0.94.0", commit, notes: [], size: 4096 });
    await loadDesktopRelease(doc, release("ffffff0000000"));
    expect(getUpdateState().currentMeta).toMatchObject({ commit: "abcdef0123456", size: null });
    await loadDesktopRelease(doc, release("abcdef0123456"));
    expect(getUpdateState()).toMatchObject({
      current: "0.94.0",
      currentMeta: { commit: "abcdef0123456", built: "2026-12-06T10:00:00Z", size: 4096 },
    });
  });
});

describe("desktop web layer", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("an old shell without webLayer behaves as before", async () => {
    setUpdateState({ webLayer: null });
    const f = fakeDesktop({ webLayer: false });
    reportBooted(f.api);
    listenForPrepare(f.api)();
    startDesktopUpdates(f.api, { checkOnStart: false, session: memoryStore() });
    await tick();
    expect(f.webCalls).toEqual([]);
    expect(getUpdateState().webLayer).toBeNull();
    expect(getUpdateActions()?.web).toBeUndefined();
  });

  it("shows the shell's state and drives the buttons", async () => {
    const f = fakeDesktop();
    setUpdateState({ webLayer: null });
    startDesktopUpdates(f.api, { checkOnStart: false, session: memoryStore() });
    await tick();
    expect(getUpdateState().webLayer?.state).toBe("idle");
    f.setWebState({ state: "ready", running: IDLE_WEB_STATE.running, version: "1.1.0" });
    expect(getUpdateState().webLayer?.state).toBe("ready");
    const web = getUpdateActions()?.web;
    await web?.download();
    await web?.reload();
    await web?.reloadAnyway();
    await web?.cancel();
    expect(f.webCalls).toEqual(["download", "apply", "applyAnyway", "cancel"]);
    f.setWebState({ state: "bogus" } as unknown as WebLayerState);
    expect(getUpdateState().webLayer?.state).toBe("ready"); // malformed push ignored
  });

  it("prepare flushes every writer, then answers with the token", async () => {
    const f = fakeDesktop();
    const order: string[] = [];
    let release: () => void = () => undefined;
    const off = registerBeforeReload(
      () =>
        new Promise<void>((resolve) => {
          release = () => {
            order.push("flushed");
            resolve();
          };
        }),
    );
    listenForPrepare(f.api);
    f.prepare("0123456789abcdef");
    await sleep(5);
    expect(f.webCalls).toEqual([]); // the slow writer has not finished
    release();
    await sleep(5);
    expect(order).toEqual(["flushed"]);
    expect(f.webCalls).toEqual(["prepared:0123456789abcdef"]);
    off();
  });

  it("prepare waits for every writer with no time limit and never answers after a failed save", async () => {
    const f = fakeDesktop();
    let finishSlow: () => void = () => undefined;
    let failFast: () => void = () => undefined;
    const offSlow = registerBeforeReload(
      () =>
        new Promise<void>((resolve) => {
          finishSlow = resolve;
        }),
    );
    const offFail = registerBeforeReload(
      () =>
        new Promise<void>((_, reject) => {
          failFast = () => reject(new Error("disk full"));
        }),
    );
    listenForPrepare(f.api);
    f.prepare("0123456789abcdef");
    await sleep(5);
    failFast();
    await sleep(5);
    expect(f.webCalls).toEqual([]); // one writer still saving
    finishSlow();
    await sleep(5);
    expect(f.webCalls).toEqual([]); // a save failed: no answer, the user can choose "Reload anyway"
    offFail();
    f.prepare("fedcba9876543210"); // asked again once the failing writer is gone
    finishSlow();
    await sleep(5);
    expect(f.webCalls).toEqual(["prepared:fedcba9876543210"]);
    offSlow();
  });

  it("booted and bootFailed carry the running layer id", async () => {
    const f = fakeDesktop();
    reportBootFailed(f.api);
    await tick();
    expect(f.webCalls).toEqual(["bootFailed:null"]);
  });
});
