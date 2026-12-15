// Order of the web update check against a fake service worker registration: the dialog must never claim "up to
// date" while a new release is about to be offered, and nothing is downloaded before the user presses Download.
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

/** The last-checked time that watchUpdates set at page load in the latest setup(). */
let loadedChecked: number | null = null;

interface Harness {
  check: typeof import("./check");
  state: typeof import("./state");
  reg: { installing: FakeWorker | null; waiting: FakeWorker | null; update: () => Promise<void> };
  phases: UpdatePhase[];
  /** A message from `source` to this page, as the worker's broadcast sends it. */
  fromWorker(source: FakeWorker, data: unknown): void;
}

async function setup(
  update: (reg: Harness["reg"]) => Promise<void>,
  onLine = true,
): Promise<Harness> {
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
    onLine,
    serviceWorker: Object.assign(events, { controller: new FakeWorker(null, 0) }),
  });
  check.watchUpdates(reg as unknown as ServiceWorkerRegistration);
  const atLoad = state.getUpdateState().lastChecked;
  state.setUpdateState({ lastChecked: null });
  loadedChecked = atLoad;
  const phases: UpdatePhase[] = [];
  state.subscribeUpdateState(() => {
    const p = state.getUpdateState().phase;
    if (phases[phases.length - 1] !== p) phases.push(p);
  });
  const fromWorker = (source: FakeWorker, data: unknown) =>
    events.dispatchEvent(Object.assign(new Event("message"), { data, source }));
  return { check, state, reg, phases, fromWorker };
}

const newer = {
  version: "0.94.0",
  notes: [],
  commit: "1234567",
  size: 2048,
  includesPage: false,
  downloaded: false,
};

/** Install of `worker` that ends at once: it waits, offered as soon as the page has read its release. */
function installs(worker: FakeWorker) {
  return async (reg: Harness["reg"]) => {
    reg.installing = worker;
    queueMicrotask(() => {
      reg.waiting = worker;
      worker.move("installed");
    });
  };
}

const progress = (state: string, percent = 0) => ({
  type: "postapad:sw",
  state,
  percent,
  update: true,
});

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

  it("slow link: an install longer than the wait stays 'Checking', then the offer appears", async () => {
    const worker = new FakeWorker(newer, 10);
    const h = await setup(async (reg) => {
      reg.installing = worker;
    });
    let finished = false;
    void h.check.checkForUpdates().then(() => (finished = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.state.getUpdateState().phase).toBe("checking");
    expect(h.state.getUpdateState().lastChecked).not.toBeNull();

    await vi.advanceTimersByTimeAsync(5 * 60_000); // far past the 60 s wait; still installing
    expect(finished).toBe(true);
    expect(h.state.getUpdateState().phase).toBe("checking");

    worker.move("installed");
    await vi.advanceTimersByTimeAsync(20);
    expect(h.state.getUpdateState()).toMatchObject({ phase: "available", next: "0.94.0" });
    expect(h.phases).toEqual(["idle", "checking", "available"]);
    expect(worker.posted).not.toContain("download");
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
    expect(h.state.getUpdateState().phase).toBe("checking");
    await vi.advanceTimersByTimeAsync(2500);
    expect(finished).toBe(true);
    expect(h.phases).toEqual(["idle", "checking", "available"]);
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
    expect(h.phases).toEqual(["idle", "checking", "current"]);
  });

  it("an install that is over before the check looks (fast) is still offered", async () => {
    const worker = new FakeWorker(newer, 10);
    const h = await setup(async (reg) => {
      worker.state = "installed";
      reg.waiting = worker; // installing already moved on to waiting
    });
    const done = h.check.checkForUpdates();
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(h.state.getUpdateState()).toMatchObject({ phase: "available", next: "0.94.0" });
    expect(h.phases).toEqual(["idle", "checking", "available"]);
  });

  it("a fast install of the running release is taken over, not left waiting", async () => {
    const worker = new FakeWorker({ ...newer, version: RUNNING, includesPage: true }, 10);
    const h = await setup(async (reg) => {
      worker.state = "installed";
      reg.waiting = worker;
    });
    const done = h.check.checkForUpdates();
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(worker.posted).toContain("skip-waiting");
    expect(h.phases).toEqual(["idle", "checking", "current"]);
  });

  it("an install that fails is an error, not 'up to date'", async () => {
    const worker = new FakeWorker(newer, 10);
    const h = await setup(async (reg) => {
      reg.installing = worker;
      queueMicrotask(() => worker.move("redundant"));
    });
    await h.check.checkForUpdates();
    expect(h.phases).toEqual(["idle", "checking", "error"]);
  });

  it("a worker replaced by a newer one is not an error", async () => {
    const first = new FakeWorker(newer, 10);
    const second = new FakeWorker(newer, 10);
    const h = await setup(async (reg) => {
      reg.installing = first;
    });
    const done = h.check.checkForUpdates();
    await vi.advanceTimersByTimeAsync(0);
    h.reg.installing = second;
    first.move("redundant");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.state.getUpdateState().phase).toBe("checking");
    h.reg.installing = null;
    h.reg.waiting = second;
    second.move("installed");
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(h.phases).not.toContain("error");
  });

  it("a later hourly check that reaches the server clears an earlier error", async () => {
    let offline = true;
    const h = await setup(() =>
      offline ? Promise.reject(new Error("offline")) : Promise.resolve(),
    );
    await h.check.checkForUpdates();
    expect(h.state.getUpdateState().phase).toBe("error");
    offline = false;
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(h.state.getUpdateState().phase).toBe("current");
    expect(h.state.getUpdateState().lastChecked).toBe(Date.now());
  });

  it("nothing new: up to date, and the last-checked time moves", async () => {
    const h = await setup(async () => undefined);
    await h.check.checkForUpdates();
    expect(h.phases).toEqual(["idle", "checking", "current"]);
    expect(h.state.getUpdateState().lastChecked).toBe(Date.now());
  });

  it("page load while offline does not count as a check; online it does", async () => {
    await setup(async () => undefined, false);
    expect(loadedChecked).toBeNull();
    await setup(async () => undefined, true);
    expect(loadedChecked).toBe(Date.now());
  });

  it("offline: an error, and the last-checked time stays where it was", async () => {
    const h = await setup(() => Promise.reject(new Error("offline")));
    await h.check.checkForUpdates();
    expect(h.phases).toEqual(["idle", "checking", "error"]);
    expect(h.state.getUpdateState().lastChecked).toBeNull();
  });
});

describe("web update download", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function found(): Promise<{ h: Harness; worker: FakeWorker }> {
    const worker = new FakeWorker(newer, 10);
    const h = await setup(installs(worker));
    const done = h.check.checkForUpdates();
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(h.state.getUpdateState().phase).toBe("available");
    return { h, worker };
  }

  it("downloads only on Download, shows the progress, and turns into Reload now when done", async () => {
    const { h, worker } = await found();
    await vi.advanceTimersByTimeAsync(10 * 60_000); // nothing happens on its own
    expect(worker.posted).not.toContain("download");
    expect(h.state.getUpdateState().phase).toBe("available");

    h.check.downloadUpdate();
    expect(worker.posted).toContain("download");
    expect(h.state.getUpdateState()).toMatchObject({ phase: "downloading", progress: null });
    h.fromWorker(worker, progress("preparing", 40));
    expect(h.state.getUpdateState()).toMatchObject({ phase: "downloading", progress: 40 });
    h.fromWorker(worker, progress("ready", 100));
    expect(h.state.getUpdateState()).toMatchObject({ phase: "ready", progress: 100 });
    expect(h.phases).toEqual(["idle", "checking", "available", "downloading", "ready"]);
  });

  it("ignores progress of the running release and of a worker that is no longer offered", async () => {
    const { h, worker } = await found();
    h.check.downloadUpdate();
    h.fromWorker(worker, { ...progress("ready", 100), update: false });
    h.fromWorker(new FakeWorker(null, 0), progress("ready", 100));
    expect(h.state.getUpdateState().phase).toBe("downloading");
  });

  it("a failed download offers Download again", async () => {
    const { h, worker } = await found();
    h.check.downloadUpdate();
    h.fromWorker(worker, progress("preparing", 10));
    h.fromWorker(worker, progress("failed", 10));
    expect(h.state.getUpdateState()).toMatchObject({ phase: "available", downloadFailed: true });
    h.check.downloadUpdate();
    expect(worker.posted.filter((r) => r === "download")).toHaveLength(2);
    expect(h.state.getUpdateState()).toMatchObject({ phase: "downloading", downloadFailed: false });
  });

  it("a download that stops reporting is shown as stopped, and later progress resumes it", async () => {
    const { h, worker } = await found();
    h.check.downloadUpdate();
    h.fromWorker(worker, progress("preparing", 10));
    await vi.advanceTimersByTimeAsync(30_000);
    h.fromWorker(worker, progress("preparing", 20)); // progress keeps the watch from firing
    await vi.advanceTimersByTimeAsync(59_000);
    expect(h.state.getUpdateState().phase).toBe("downloading");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.state.getUpdateState()).toMatchObject({ phase: "available", downloadFailed: true });
    h.fromWorker(worker, progress("preparing", 30));
    expect(h.state.getUpdateState()).toMatchObject({ phase: "downloading", progress: 30 });
  });

  it("Reload now does nothing before the download is done", async () => {
    const { h, worker } = await found();
    await h.check.applyUpdate();
    expect(worker.posted).not.toContain("skip-waiting");
    expect(h.state.getUpdateState().phase).toBe("available");
  });

  it("a waiting release that is already downloaded is offered as ready", async () => {
    const worker = new FakeWorker({ ...newer, downloaded: true }, 10);
    const h = await setup(installs(worker));
    const done = h.check.checkForUpdates();
    await vi.advanceTimersByTimeAsync(50);
    await done;
    expect(h.state.getUpdateState().phase).toBe("ready");
  });
});
