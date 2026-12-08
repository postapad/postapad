import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { peerMirrorScope, remoteMirrorScope, setMirrorScope } from "./mirror-scope";
import {
  PENDING_PREFIX,
  pendingKey,
  pendingPrefix,
  SaveScheduler,
  readPending,
  recoverPending,
  type PageEvents,
  type PendingStorage,
} from "./save-scheduler";

const ID = "01J9ZZZZZZZZZZZZZZZZZZZZZZ";

class FakeStorage implements PendingStorage {
  readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  key(i: number): string | null {
    return [...this.map.keys()][i] ?? null;
  }
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

function fakePage() {
  const doc = new Map<string, () => void>();
  const win = new Map<string, () => void>();
  const events = {
    document: {
      visibilityState: "visible",
      addEventListener: (t: string, f: () => void) => void doc.set(t, f),
      removeEventListener: (t: string) => void doc.delete(t),
    },
    window: {
      addEventListener: (t: string, f: () => void) => void win.set(t, f),
      removeEventListener: (t: string) => void win.delete(t),
    },
  };
  return { events: events as unknown as PageEvents, doc, win, state: events.document };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("SaveScheduler", () => {
  it("mirrors synchronously and writes once, 500 ms after the last change", async () => {
    const storage = new FakeStorage();
    const write = vi.fn(async () => undefined);
    const s = new SaveScheduler({ write, storage });
    s.schedule(ID, "a");
    expect(storage.getItem(PENDING_PREFIX + ID)).toContain('"a"');
    await vi.advanceTimersByTimeAsync(400);
    s.schedule(ID, "ab");
    await vi.advanceTimersByTimeAsync(400);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(ID, "ab");
    expect(storage.map.size).toBe(0);
    expect(s.hasPending()).toBe(false);
  });

  it("a flush queued behind a finished write does not write the stored text again", async () => {
    const write = vi.fn(async () => undefined);
    const s = new SaveScheduler({ write, storage: new FakeStorage() });
    s.schedule(ID, "a");
    const first = s.flush(ID);
    const second = s.flush(ID); // queued while the first write is in flight
    await Promise.all([first, second]);
    expect(write).toHaveBeenCalledTimes(1);
    expect(s.hasPending(ID)).toBe(false);
  });

  it("flush writes immediately and cancels the timer", async () => {
    const write = vi.fn(async () => undefined);
    const s = new SaveScheduler({ write, storage: new FakeStorage() });
    s.schedule(ID, "x");
    await s.flush();
    expect(write).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("keeps text pending after a failed write and retries on the next flush", async () => {
    const storage = new FakeStorage();
    let fail = true;
    const onError = vi.fn();
    const write = vi.fn(async () => {
      if (fail) throw new Error("disk full");
    });
    const s = new SaveScheduler({ write, storage, onError });
    s.schedule(ID, "keep me");
    await s.flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(s.hasPending(ID)).toBe(true);
    expect(readPending(storage)).toEqual([expect.objectContaining({ id: ID, text: "keep me" })]);
    fail = false;
    await s.flush();
    expect(write).toHaveBeenLastCalledWith(ID, "keep me");
    expect(storage.map.size).toBe(0);
  });

  it("does not clear newer text that arrives while a write is in flight", async () => {
    const storage = new FakeStorage();
    const release: (() => void)[] = [];
    const written: string[] = [];
    const write = vi.fn(
      (_id: string, text: string) =>
        new Promise<void>((resolve) => {
          release.push(() => {
            written.push(text);
            resolve();
          });
        }),
    );
    const s = new SaveScheduler({ write, storage });
    s.schedule(ID, "one");
    const first = s.flush();
    await vi.advanceTimersByTimeAsync(0);
    s.schedule(ID, "two");
    release[0]!();
    await first;
    expect(s.hasPending(ID)).toBe(true);
    expect(storage.getItem(PENDING_PREFIX + ID)).toContain('"two"');
    const second = s.flush();
    await vi.advanceTimersByTimeAsync(0);
    release[1]!();
    await second;
    expect(written).toEqual(["one", "two"]);
    expect(storage.map.size).toBe(0);
  });

  it("keeps text scheduled after a discard while the old write is in flight", async () => {
    const storage = new FakeStorage();
    const release: (() => void)[] = [];
    const written: string[] = [];
    const write = vi.fn(
      (_id: string, text: string) =>
        new Promise<void>((resolve) => {
          release.push(() => {
            written.push(text);
            resolve();
          });
        }),
    );
    const s = new SaveScheduler({ write, storage });
    s.schedule(ID, "old");
    const first = s.flush();
    await vi.advanceTimersByTimeAsync(0);
    s.discard(ID);
    s.schedule(ID, "newer");
    release[0]!();
    await first;
    expect(s.hasPending(ID)).toBe(true);
    expect(storage.getItem(PENDING_PREFIX + ID)).toContain('"newer"');
    const second = s.flush();
    await vi.advanceTimersByTimeAsync(0);
    release[1]!();
    await second;
    expect(written).toEqual(["old", "newer"]);
    expect(s.hasPending(ID)).toBe(false);
  });

  it("records the text being written next to newer text, and drops it once that write is done", async () => {
    const storage = new FakeStorage();
    let release: () => void = () => undefined;
    let fail: (e: unknown) => void = () => undefined;
    let rev = "r0";
    const write = vi.fn(
      () =>
        new Promise<void>((resolve, reject) => {
          release = () => {
            rev = "r1";
            resolve();
          };
          fail = reject;
        }),
    );
    const s = new SaveScheduler({ write, storage, baseOf: () => rev });
    s.schedule(ID, "one");
    expect(readPending(storage)).toEqual([
      { id: ID, text: "one", at: expect.any(Number) as number, base: "r0" },
    ]);
    const first = s.flush();
    await vi.advanceTimersByTimeAsync(0);
    s.schedule(ID, "one two");
    // The page may go now: "one" can still land, and then the stored rev is no longer r0.
    expect(readPending(storage)[0]).toMatchObject({ text: "one two", base: "r0", writing: "one" });
    release();
    await first;
    expect(readPending(storage)[0]).toEqual({
      id: ID,
      text: "one two",
      at: expect.any(Number) as number,
      base: "r1",
    });
    // A failed write records nothing new; newer text scheduled after it carries no stale in-flight text.
    const second = s.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(readPending(storage)[0]?.writing).toBeUndefined(); // it writes the mirrored text itself
    fail(new Error("disk full"));
    await second;
    s.schedule(ID, "one two three");
    expect(readPending(storage)[0]).not.toHaveProperty("writing");
  });

  it("keeps the newest text in a full mirror by leaving out the text being written", async () => {
    const storage = new FakeStorage();
    const limit = 80; // one text and its base fit, two texts do not
    const setItem = storage.setItem.bind(storage);
    storage.setItem = (k, v) => {
      if (v.length > limit) throw new Error("QuotaExceededError");
      setItem(k, v);
    };
    const write = vi.fn(() => new Promise<void>(() => undefined)); // never returns: the page goes away
    const s = new SaveScheduler({ write, storage, baseOf: () => "r0" });
    s.schedule(ID, "x".repeat(20));
    void s.flush();
    await vi.advanceTimersByTimeAsync(0);
    s.schedule(ID, "y".repeat(25)); // with the in-flight text it would not fit
    expect(readPending(storage)[0]).toEqual({
      id: ID,
      text: "y".repeat(25),
      at: expect.any(Number) as number,
      base: "r0",
    });
  });

  it("flushes on visibilitychange to hidden and on pagehide, not when visible", async () => {
    const write = vi.fn(async () => undefined);
    const s = new SaveScheduler({ write, storage: new FakeStorage() });
    const page = fakePage();
    const unbind = s.bindPageEvents(page.events);
    s.schedule(ID, "a");
    page.doc.get("visibilitychange")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).not.toHaveBeenCalled();
    page.state.visibilityState = "hidden";
    page.doc.get("visibilitychange")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledTimes(1);
    s.schedule(ID, "b");
    page.win.get("pagehide")!();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).toHaveBeenCalledTimes(2);
    unbind();
    expect(page.doc.size + page.win.size).toBe(0);
  });

  it("works without a usable localStorage", async () => {
    const write = vi.fn(async () => undefined);
    const throwing = new FakeStorage();
    throwing.setItem = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    const s = new SaveScheduler({ write, storage: throwing });
    s.schedule(ID, "a");
    await s.flush();
    expect(write).toHaveBeenCalledWith(ID, "a");
  });
});

describe("pending recovery", () => {
  it("writes leftovers from a dead tab and clears them", async () => {
    const storage = new FakeStorage();
    storage.setItem(PENDING_PREFIX + ID, JSON.stringify({ text: "lost typing", at: 5 }));
    storage.setItem("postapad:settings", "{}");
    storage.setItem(PENDING_PREFIX + "BAD", "not json");
    const seen: string[] = [];
    const result = await recoverPending(async (e) => void seen.push(`${e.id}:${e.text}`), storage);
    expect(seen).toEqual([`${ID}:lost typing`]);
    expect(result.recovered).toEqual([ID]);
    expect(result.failed).toEqual([]);
    expect(storage.getItem(PENDING_PREFIX + ID)).toBeNull();
    expect(storage.getItem("postapad:settings")).toBe("{}");
  });

  it("keeps an entry whose recovery write fails", async () => {
    const storage = new FakeStorage();
    storage.setItem(PENDING_PREFIX + ID, JSON.stringify({ text: "precious", at: 1 }));
    const result = await recoverPending(async () => {
      throw new Error("conflict");
    }, storage);
    expect(result.failed).toHaveLength(1);
    expect(readPending(storage)).toHaveLength(1);
  });
});

describe("pending mirror per vault (desktop)", () => {
  afterEach(() => setMirrorScope(null));
  it("never offers the text of one vault to another, and keeps it for its own", async () => {
    const storage = new FakeStorage();
    setMirrorScope("vault-a");
    storage.setItem(pendingPrefix() + ID, JSON.stringify({ text: "typed in A", at: 5 }));
    expect(readPending(storage).map((e) => e.text)).toEqual(["typed in A"]);

    setMirrorScope("vault-b");
    expect(readPending(storage)).toEqual([]);
    const seen: string[] = [];
    await recoverPending(async (e) => void seen.push(e.text), storage);
    expect(seen).toEqual([]);

    setMirrorScope("vault-a");
    expect(readPending(storage).map((e) => e.text)).toEqual(["typed in A"]);
  });
});

describe("pending mirror per remote and peer vault (browser)", () => {
  afterEach(() => setMirrorScope(null));
  it("keeps local, server and peer vault text apart", () => {
    const storage = new FakeStorage();
    const put = (text: string): void =>
      storage.setItem(pendingPrefix() + ID, JSON.stringify({ text, at: 5 }));
    const texts = (): string[] => readPending(storage).map((e) => e.text);
    setMirrorScope(null);
    put("local");
    setMirrorScope(remoteMirrorScope("https://a.example", "team"));
    expect(texts()).toEqual([]);
    put("server");
    setMirrorScope(remoteMirrorScope("https://b.example", "team"));
    expect(texts()).toEqual([]);
    setMirrorScope(peerMirrorScope("dev1", "team"));
    expect(texts()).toEqual([]);
    put("peer");
    setMirrorScope(remoteMirrorScope("https://a.example", "team"));
    expect(texts()).toEqual(["server"]);
    setMirrorScope(null);
    expect(texts()).toEqual(["local"]);
  });
});

describe("pending mirror per writer (several windows edit)", () => {
  const A = "0a0a0a0a-page-a";
  const B = "0b0b0b0b-page-b";
  it("each page writes and removes only its own entry of a note", async () => {
    {
      const storage = new FakeStorage();
      let finishA: () => void = () => undefined;
      const a = new SaveScheduler({
        write: () => new Promise<void>((r) => (finishA = r)),
        storage,
        writer: A,
      });
      const b = new SaveScheduler({
        write: () => new Promise(() => undefined),
        storage,
        writer: B,
      });
      a.schedule(ID, "typed in A");
      const flushing = a.flush(ID); // A's write is slow (frozen page)
      b.schedule(ID, "typed in B after the take over");
      expect(storage.getItem(pendingKey(ID, A))).toContain("typed in A");
      expect(storage.getItem(pendingKey(ID, B))).toContain("typed in B");
      for (let i = 0; i < 5; i++) await Promise.resolve(); // A's write has started
      finishA(); // A's late write lands: only its own entry goes
      await flushing;
      expect(storage.getItem(pendingKey(ID, A))).toBeNull();
      expect(storage.getItem(pendingKey(ID, B))).toContain("typed in B");
      a.dispose();
      b.dispose();
    }
  });

  it("recovery takes only entries of pages that are gone, each once, and leaves live pages alone", async () => {
    const storage = new FakeStorage();
    storage.setItem(pendingKey(ID, A), JSON.stringify({ text: "of the gone page", at: 1 }));
    storage.setItem(pendingKey(ID, B), JSON.stringify({ text: "of the live page", at: 2 }));
    const gone = new Set([A]);
    const busy = new Set<string>();
    // Like the writer lock: only one tab can hold a gone page's lock at a time.
    const claim = async (w: string, run: () => Promise<void>) => {
      if (!gone.has(w) || busy.has(w)) return false;
      busy.add(w);
      try {
        await run();
      } finally {
        busy.delete(w);
      }
      return true;
    };
    const seen: string[] = [];
    const write = async (e: { text: string }) => {
      await Promise.resolve();
      seen.push(e.text);
    };
    // Two tabs recover at the same time: the gone page's text is written once.
    const [r1, r2] = await Promise.all([
      recoverPending(write, storage, claim),
      recoverPending(write, storage, claim),
    ]);
    expect(seen).toEqual(["of the gone page"]);
    expect(storage.getItem(pendingKey(ID, A))).toBeNull();
    expect(storage.getItem(pendingKey(ID, B))).toContain("of the live page");
    expect(r1.live).toContain(B);
    expect([...r1.live, ...r2.live].filter((w) => w === A).length).toBe(1);
  });
});
