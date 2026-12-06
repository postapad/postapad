// Order of the web update check against a fake service worker registration: the dialog must never claim "up to
// date" while a new release is being downloaded or is about to be offered.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdatePhase } from "./state";

const RUNNING = "0.93.0";

/** A service worker whose state the test moves by hand; it answers the release request after `replyMs`. */
class FakeWorker extends EventTarget {
  state: ServiceWorkerState = "installing";
  posted: string[] = [];
  constructor(
    private reply: unknown,
    private replyMs: number,
  ) {
    super();
  }
  postMessage(msg: { request: string }, transfer?: { postMessage(d: unknown): void }[]): void {
    this.posted.push(msg.request);
    if (msg.request === "release")
      setTimeout(() => transfer?.[0]?.postMessage(this.reply), this.replyMs);
  }
  move(state: ServiceWorkerState): void {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

/** Synchronous stand-in for MessageChannel: port2.postMessage delivers to port1.onmessage on a microtask. */
class FakeChannel {
  port1: { onmessage: ((e: { data: unknown }) => void) | null } = { onmessage: null };
  port2 = {
    postMessage: (data: unknown) => queueMicrotask(() => this.port1.onmessage?.({ data })),
  };
}

function fakeDocument(): Document {
  const metas: Record<string, string> = {
    "postapad-version": RUNNING,
    "postapad-commit": "abcdef0123456",
    "postapad-built": "",
  };
  return {
    baseURI: "https://example.test/",
    addEventListener: () => undefined,
    visibilityState: "visible",
    querySelector: (sel: string) => {
      const name = /name="([^"]+)"/.exec(sel)?.[1];
      if (name && name in metas) return { getAttribute: () => metas[name] };
      return null;
    },
  } as unknown as Document;
}

interface Harness {
  check: typeof import("./check");
  state: typeof import("./state");
  reg: { installing: FakeWorker | null; waiting: FakeWorker | null; update: () => Promise<void> };
  phases: UpdatePhase[];
}

async function setup(update: (reg: Harness["reg"]) => Promise<void>): Promise<Harness> {
  vi.resetModules();
  const state = await import("./state");
  const check = await import("./check");
  const reg: Harness["reg"] = {
    installing: null,
    waiting: null,
    update: () => update(reg),
  };
  const events = new EventTarget() as EventTarget & Record<string, unknown>;
  (reg as unknown as EventTarget & Record<string, unknown>).addEventListener = () => undefined;
  vi.stubGlobal("document", fakeDocument());
  vi.stubGlobal("MessageChannel", FakeChannel);
  vi.stubGlobal("navigator", {
    serviceWorker: Object.assign(events, { controller: new FakeWorker(null, 0) }),
  });
  check.watchUpdates(reg as unknown as ServiceWorkerRegistration);
  state.setUpdateState({ lastChecked: null });
  const phases: UpdatePhase[] = [];
  state.subscribeUpdateState(() => {
    const p = state.getUpdateState().phase;
    if (phases[phases.length - 1] !== p) phases.push(p);
  });
  return { check, state, reg, phases };
}

const newer = { version: "0.94.0", notes: [], commit: "1234567", size: 2048, includesPage: false };

describe("web update check order", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("slow link: a download longer than the wait stays 'Downloading', then the offer appears", async () => {
    const worker = new FakeWorker(newer, 10);
    const h = await setup(async (reg) => {
      reg.installing = worker;
    });
    let finished = false;
    void h.check.checkForUpdates().then(() => (finished = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.state.getUpdateState().phase).toBe("downloading");
    expect(h.state.getUpdateState().lastChecked).not.toBeNull();

    await vi.advanceTimersByTimeAsync(5 * 60_000); // far past the 60 s wait; still installing
    expect(finished).toBe(true);
    expect(h.state.getUpdateState().phase).toBe("downloading");

    worker.move("installed");
    await vi.advanceTimersByTimeAsync(20);
    expect(h.state.getUpdateState()).toMatchObject({ phase: "available", next: "0.94.0" });
    expect(h.phases).toEqual(["idle", "checking", "downloading", "available"]);
  });

  it("fast link: the check ends only after the offer, never showing 'up to date' in between", async () => {
    const worker = new FakeWorker(newer, 3000); // the worker answers slowly
    const h = await setup(async (reg) => {
      reg.installing = worker;
      queueMicrotask(() => worker.move("installed"));
    });
    let finished = false;
    void h.check.checkForUpdates().then(() => (finished = true));
    await vi.advanceTimersByTimeAsync(1000);
    expect(finished).toBe(false);
    expect(h.state.getUpdateState().phase).toBe("downloading");
    await vi.advanceTimersByTimeAsync(2500);
    expect(finished).toBe(true);
    expect(h.phases).toEqual(["idle", "checking", "downloading", "available"]);
  });

  it("a release the page already runs is taken over and then reported as up to date", async () => {
    const worker = new FakeWorker({ ...newer, version: RUNNING, includesPage: true }, 10);
    const h = await setup(async (reg) => {
      reg.installing = worker;
      queueMicrotask(() => worker.move("installed"));
    });
    const done = h.check.checkForUpdates();
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(worker.posted).toContain("skip-waiting");
    expect(h.phases).toEqual(["idle", "checking", "downloading", "current"]);
  });

  it("an install that fails is an error, not 'up to date'", async () => {
    const worker = new FakeWorker(newer, 10);
    const h = await setup(async (reg) => {
      reg.installing = worker;
      queueMicrotask(() => worker.move("redundant"));
    });
    await h.check.checkForUpdates();
    expect(h.phases).toEqual(["idle", "checking", "downloading", "error"]);
  });

  it("nothing new: up to date, and the last-checked time moves", async () => {
    const h = await setup(async () => undefined);
    await h.check.checkForUpdates();
    expect(h.phases).toEqual(["idle", "checking", "current"]);
    expect(h.state.getUpdateState().lastChecked).toBe(Date.now());
  });

  it("offline: an error, and the last-checked time stays where it was", async () => {
    const h = await setup(() => Promise.reject(new Error("offline")));
    await h.check.checkForUpdates();
    expect(h.phases).toEqual(["idle", "checking", "error"]);
    expect(h.state.getUpdateState().lastChecked).toBeNull();
  });
});
