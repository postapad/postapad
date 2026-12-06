/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment -- a structural Web Locks double */
import { describe, expect, it } from "vitest";
import { EditLocks, localPolicy, type YieldHook, type YieldJob } from "../src/windows/edit-lock";
import { parseWindowsMessage, type WindowsMessage } from "../src/windows/route";

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OTHER = "01ARZ3NDEKTSV4RRFFQ69G5FAW";

const abortError = (m: string) => Object.assign(new Error(m), { name: "AbortError" });
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
async function settle(n = 10): Promise<void> {
  for (let i = 0; i < n; i++) await tick();
}

interface Req {
  mode: "shared" | "exclusive";
  cb: (l: unknown) => unknown;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}
interface Holder {
  mode: "shared" | "exclusive";
  abort: (e: Error) => void;
}

/**
 * A Web Locks double that grants like the real one: always in a later task (never inside `request`), exclusive and
 * shared modes, FIFO queue, ifAvailable, steal (the old holder's request rejects with AbortError) and abort signals.
 */
class FakeLocks {
  private held = new Map<string, Holder[]>();
  private queue = new Map<string, Req[]>();
  request(name: string, a: any, b?: any): Promise<unknown> {
    const opts = typeof a === "function" ? {} : a;
    const cb = typeof a === "function" ? a : b;
    return new Promise((resolve, reject) => {
      const req: Req = { mode: opts.mode ?? "exclusive", cb, resolve, reject };
      const signal: AbortSignal | undefined = opts.signal;
      if (signal?.aborted) {
        reject(abortError("aborted"));
        return;
      }
      signal?.addEventListener("abort", () => {
        const q = this.queue.get(name) ?? [];
        const i = q.indexOf(req);
        if (i >= 0) {
          q.splice(i, 1);
          reject(abortError("aborted"));
        }
      });
      setTimeout(() => {
        if (opts.steal) {
          for (const h of this.held.get(name) ?? []) h.abort(abortError("stolen"));
          this.held.set(name, []);
          this.grant(name, req);
          return;
        }
        if (opts.ifAvailable) {
          if (this.grantable(name, req.mode) && (this.queue.get(name) ?? []).length === 0)
            this.grant(name, req);
          else Promise.resolve(cb(null)).then(resolve, reject);
          return;
        }
        this.queue.set(name, [...(this.queue.get(name) ?? []), req]);
        this.pump(name);
      }, 0);
    });
  }
  private grantable(name: string, mode: string): boolean {
    const h = this.held.get(name) ?? [];
    return h.length === 0 || (mode === "shared" && h.every((x) => x.mode === "shared"));
  }
  private pump(name: string): void {
    const q = this.queue.get(name) ?? [];
    while (q.length > 0 && this.grantable(name, q[0]!.mode)) this.grant(name, q.shift()!);
  }
  private grant(name: string, req: Req): void {
    let settled = false;
    const holder: Holder = { mode: req.mode, abort: () => undefined };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      const list = this.held.get(name) ?? [];
      const i = list.indexOf(holder);
      if (i >= 0) list.splice(i, 1);
      fn();
      setTimeout(() => this.pump(name), 0);
    };
    holder.abort = (e) => finish(() => req.reject(e));
    this.held.set(name, [...(this.held.get(name) ?? []), holder]);
    Promise.resolve()
      .then(() => req.cb({ name, mode: req.mode }))
      .then(
        (v) => finish(() => req.resolve(v)),
        (e: unknown) => finish(() => req.reject(e)),
      );
  }
  /** The names held now (tests). */
  heldNames(): string[] {
    return [...this.held].filter(([, h]) => h.length > 0).map(([n]) => n);
  }
}

interface Win {
  locks: EditLocks;
  focused: boolean;
  front: () => void;
  focusCalls: number;
  /** Closes the page: its writer lock frees. */
  close: () => void;
}

function setup(opts: { deafA?: boolean; silentMs?: number; busyMs?: number } = {}) {
  const fake = new FakeLocks();
  const locks = fake as unknown as LockManager;
  const sent: WindowsMessage[] = [];
  const handlers = new Map<string, (m: WindowsMessage) => void>();
  const make = (own: string, deaf = false): Win => {
    let endPage: () => void = () => undefined;
    void locks.request(`writer-${own}`, () => new Promise<void>((r) => (endPage = r)));
    const w: Win = {
      locks: null as unknown as EditLocks,
      focused: true,
      front: () => undefined,
      focusCalls: 0,
      close: () => {
        handlers.delete(own);
        endPage();
      },
    };
    w.locks = new EditLocks({
      locks,
      lockName: (id) => `postapad:note-${id}`,
      writerLockName: (o) => `writer-${o}`,
      ownId: own,
      send: (m) => {
        sent.push(m);
        for (const [k, h] of handlers)
          if (k !== own) queueMicrotask(() => h(parseWindowsMessage(m)!));
      },
      listen: (fn) => {
        if (!deaf) handlers.set(own, fn);
        return () => void handlers.delete(own);
      },
      policy: localPolicy(opts.silentMs ?? 30, opts.busyMs ?? 120),
      focusSelf: () => {
        w.focusCalls++;
      },
      hasFocus: () => w.focused,
      onFront: (fn) => {
        w.front = fn;
        return () => undefined;
      },
    });
    return w;
  };
  const A = make("A", opts.deafA);
  const B = make("B");
  return { A, B, a: A.locks, b: B.locks, sent, fake };
}

const job = (over: Partial<YieldJob> = {}): YieldJob => ({
  busy: false,
  settle: () => Promise.resolve(),
  write: () => Promise.resolve(),
  ...over,
});

describe("edit lock handoff", () => {
  it("per note: a second window holds another note while the first holds this one", async () => {
    const { a, b } = setup();
    await a.claim(ID).ready;
    expect(await b.claim(ID).ready).toBe("elsewhere");
    expect(await b.claim(OTHER).ready).toBe("held");
    expect(a.state(ID)).toBe("held");
  });

  it("the holder answers: the composition ends, then the editor is read-only, then it writes, then the requester takes it", async () => {
    const { a, b, sent } = setup();
    await a.claim(ID).ready;
    await b.claim(ID).ready;
    const order: string[] = [];
    const lost: string[] = [];
    a.onLost((id) => lost.push(id));
    const hook: YieldHook = () =>
      job({
        busy: true,
        settle: async () => {
          await tick();
          order.push(`settled while ${a.state(ID)}`);
        },
        write: async () => {
          order.push(`write while ${a.state(ID)}`);
          await tick();
        },
      });
    a.addYieldHook(hook);
    const res = await b.takeOver(ID);
    expect(res).toEqual({ ok: true });
    // The composition is committed while still editable; nothing can be typed while the text is written.
    expect(order).toEqual(["settled while held", "write while moved"]);
    await settle();
    expect(b.state(ID)).toBe("held");
    expect(a.state(ID)).toBe("moved");
    expect(lost).toEqual([]); // an agreed handover, not a loss
    expect(sent.some((m) => m.type === "release-reply" && m.status === "released")).toBe(true);
  });

  it("a holder that stays silent is overruled after the short window; its text stays with it", async () => {
    const { a, b } = setup({ deafA: true });
    await a.claim(ID).ready;
    await b.claim(ID).ready;
    const lost: string[] = [];
    a.onLost((id) => lost.push(id));
    const res = await b.takeOver(ID);
    expect(res).toEqual({ ok: true });
    await settle();
    expect(b.state(ID)).toBe("held");
    // The old holder's lock rejected with AbortError: read-only, told about the loss (it keeps what it holds).
    expect(a.state(ID)).toBe("moved");
    expect(lost).toEqual([ID]);
  });

  it("a write in flight that ends in time: the take over still succeeds", async () => {
    const { a, b } = setup();
    await a.claim(ID).ready;
    await b.claim(ID).ready;
    a.addYieldHook(() => job({ busy: true, write: () => new Promise((r) => setTimeout(r, 40)) }));
    expect(await b.takeOver(ID)).toEqual({ ok: true });
    expect(b.state(ID)).toBe("held");
  });

  it("busy past the bound: the holder keeps editing, the requester gets the notice and the holder comes to the front", async () => {
    const { A, a, b, sent } = setup({ busyMs: 40 });
    await a.claim(ID).ready;
    await b.claim(ID).ready;
    let finish: () => void = () => undefined;
    const off = a.addYieldHook(() =>
      job({ busy: true, write: () => new Promise<void>((r) => (finish = r)) }),
    );
    const res = await b.takeOver(ID);
    expect(res).toEqual({ ok: false, reason: "busy" });
    expect(sent.some((m) => m.type === "release-cancel" && m.noteId === ID)).toBe(true);
    await settle();
    expect(A.focusCalls).toBeGreaterThan(0); // the focus request reaches the holder while it still writes
    finish(); // the write ends after the requester gave up
    await settle();
    // Clear end state: the holder edits again (it never let the lock go), the requester waits read-only.
    expect(a.state(ID)).toBe("held");
    expect(b.state(ID)).toBe("elsewhere");
    expect(sent.some((m) => m.type === "release-reply" && m.status === "released")).toBe(false);
    // Retry works once the holder is idle.
    off();
    a.addYieldHook(() => job());
    expect(await b.takeOver(ID)).toEqual({ ok: true });
  });

  it("a holder that cannot store its text keeps the note and says so", async () => {
    const { A, a, b, sent } = setup();
    await a.claim(ID).ready;
    await b.claim(ID).ready;
    a.addYieldHook(() => job({ busy: true, write: () => Promise.reject(new Error("conflict")) }));
    expect(await b.takeOver(ID)).toEqual({ ok: false, reason: "failed" });
    await settle();
    expect(a.state(ID)).toBe("held");
    expect(b.state(ID)).toBe("elsewhere");
    expect(sent.some((m) => m.type === "release-reply" && m.status === "released")).toBe(false);
    expect(A.focusCalls).toBeGreaterThan(0);
  });

  it("the requester's page goes away after the holder answered: the holder edits again", async () => {
    const { B, a, b } = setup();
    await a.claim(ID).ready;
    const claimB = b.claim(ID);
    await claimB.ready;
    let release: () => void = () => undefined;
    // The holder answers "released" only after the requester is gone, so the requester never steals.
    a.addYieldHook(() => job({ busy: true, write: () => new Promise<void>((r) => (release = r)) }));
    const taking = b.takeOver(ID);
    await settle();
    expect(a.state(ID)).toBe("moved");
    claimB.release();
    B.close();
    release();
    await taking;
    await settle(20);
    expect(a.state(ID)).toBe("held");
  });

  it("a note that is free is taken without any negotiation", async () => {
    const { a, b, sent } = setup();
    expect(await a.claim(ID).ready).toBe("held");
    expect(await b.claim(OTHER).ready).toBe("held");
    expect(sent).toEqual([]);
  });
});

describe("claims released before the grant", () => {
  it("fast note switching: a claim released before its grant gives the lock back at once", async () => {
    const { a, b, fake } = setup();
    // The user arrows through the list: each note is claimed and let go before the browser grants it.
    for (const id of [ID, OTHER]) a.claim(id).release();
    await settle();
    expect(fake.heldNames().filter((n) => n.startsWith("postapad:note-"))).toEqual([]);
    expect(await b.claim(ID).ready).toBe("held");
    expect(await b.claim(OTHER).ready).toBe("held");
    expect(a.state(ID)).toBe("none");
  });

  it("switching away and back: the same window ends up holding the note", async () => {
    const { a } = setup();
    a.claim(ID).release();
    const again = a.claim(ID);
    await again.ready;
    await settle();
    expect(again.state()).toBe("held");
  });

  it("closing the window during a take over leaves the holder editing and takes nothing", async () => {
    const { a, b, fake } = setup();
    await a.claim(ID).ready;
    const claimB = b.claim(ID);
    await claimB.ready;
    a.addYieldHook(() => job({ busy: true, write: () => new Promise((r) => setTimeout(r, 10)) }));
    const taking = b.takeOver(ID);
    await settle(2);
    claimB.release(); // the note window closes while the holder writes
    expect((await taking).ok).toBe(false);
    await settle(20);
    expect(a.state(ID)).toBe("held");
    expect(b.state(ID)).toBe("none");
    expect(fake.heldNames()).toContain(`postapad:note-${ID}`);
  });
});

describe("who takes a note back", () => {
  it("only the window in the front takes a freed note; a background one takes it when it comes forward", async () => {
    const { A, B, a, b } = setup();
    const held = a.claim(ID);
    await held.ready;
    B.focused = false;
    await b.claim(ID).ready;
    held.release(); // A switches away; B is in the background
    await settle();
    expect(b.state(ID)).toBe("elsewhere");
    B.focused = true;
    B.front();
    await settle();
    expect(b.state(ID)).toBe("held");
    expect(A.focusCalls).toBe(0);
  });
});

describe("stale writes after a take over", () => {
  it("the old holder's write on the rev it loaded is rejected; the new text stays", async () => {
    const { MemoryBackend, StorageError, createNoteText, ulid } = await import("@postapad/core");
    const store = new MemoryBackend();
    const id = ulid();
    const F = { id, created: "2026-01-01T00:00:00Z" };
    const first = await store.create(createNoteText(F, "one\n"), {});
    const revLoaded = first.rev; // both windows loaded this version
    // The new holder writes after the take over.
    await store.write(first.id, createNoteText(F, "two from the new holder\n"), {
      expectedRev: revLoaded,
    });
    // The old holder (stolen from) still tries to save what it typed on the older version.
    await expect(
      store.write(first.id, createNoteText(F, "late text of the old holder\n"), {
        expectedRev: revLoaded,
      }),
    ).rejects.toSatisfy((e: unknown) => e instanceof StorageError && e.code === "conflict");
    const now = await store.read(first.id);
    expect(now.text).toContain("two from the new holder");
  });
});
