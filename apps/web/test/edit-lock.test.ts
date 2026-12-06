/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call */
import { describe, expect, it } from "vitest";
import { EditLocks, localPolicy, type YieldHook } from "../src/windows/edit-lock";
import { parseWindowsMessage, type WindowsMessage } from "../src/windows/route";

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

/** A small Web Locks double: exclusive, ifAvailable, steal, shared waiting with an abort signal. */
class FakeLocks {
  private held = new Map<string, { done: () => void; abort: (e: Error) => void }>();
  private waiting = new Map<string, (() => void)[]>();
  request(name: string, opts: any, cb: (l: unknown) => unknown): Promise<unknown> {
    const grant = (): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const finish = () => {
          this.held.delete(name);
          resolve(undefined);
          (this.waiting.get(name) ?? []).splice(0).forEach((w) => w());
        };
        this.held.set(name, {
          done: finish,
          abort: (e) => {
            this.held.delete(name);
            reject(e);
            (this.waiting.get(name) ?? []).splice(0).forEach((w) => w());
          },
        });
        Promise.resolve(cb({ name })).then(finish, reject);
      });
    if (opts.mode === "shared") {
      return new Promise((resolve, reject) => {
        const run = () => {
          if (opts.signal?.aborted) return;
          void Promise.resolve(cb({ name })).then(() => resolve(undefined));
        };
        opts.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("a"), { name: "AbortError" })),
        );
        if (!this.held.has(name)) run();
        else this.waiting.set(name, [...(this.waiting.get(name) ?? []), run]);
      });
    }
    if (opts.steal) {
      this.held.get(name)?.abort(Object.assign(new Error("stolen"), { name: "AbortError" }));
      return grant();
    }
    if (this.held.has(name)) {
      if (opts.ifAvailable) return Promise.resolve(cb(null)).then(() => undefined);
      return new Promise(() => undefined);
    }
    return grant();
  }
}

function setup(opts: { deafA?: boolean; silentMs?: number; busyMs?: number } = {}) {
  const locks = new FakeLocks() as unknown as LockManager;
  const sent: WindowsMessage[] = [];
  const handlers = new Map<string, (m: WindowsMessage) => void>();
  const make = (own: string, deaf = false) => {
    const e = new EditLocks({
      locks,
      lockName: (id) => `postapad:note-${id}`,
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
      focusSelf: () => undefined,
    });
    return e;
  };
  return { a: make("A", opts.deafA), b: make("B"), sent };
}

describe("edit lock handoff", () => {
  it("per note: a second window holds another note while the first holds this one", async () => {
    const { a, b } = setup();
    const other = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    await a.claim(ID).ready;
    expect(await b.claim(ID).ready).toBe("elsewhere");
    expect(await b.claim(other).ready).toBe("held");
    expect(a.state(ID)).toBe("held");
  });

  it("the holder answers: it writes first, then the requester takes the note (no steal)", async () => {
    const { a, b, sent } = setup();
    await a.claim(ID).ready;
    await b.claim(ID).ready;
    const order: string[] = [];
    const lost: string[] = [];
    a.onLost((id) => lost.push(id));
    const hook: YieldHook = () => ({
      busy: false,
      done: Promise.resolve().then(() => void order.push("flushed")),
    });
    a.addYieldHook(hook);
    const res = await b.takeOver(ID);
    expect(res).toEqual({ ok: true });
    expect(order).toEqual(["flushed"]);
    expect(b.state(ID)).toBe("held");
    expect(a.state(ID)).toBe("moved");
    expect(lost).toEqual([]);
    expect(sent.some((m) => m.type === "release-reply" && m.status === "released")).toBe(true);
  });

  it("a holder that stays silent is overruled after the short window; its text stays with it", async () => {
    const { a, b } = setup({ deafA: true });
    await a.claim(ID).ready;
    await b.claim(ID).ready;
    const lost: string[] = [];
    a.onLost((id) => lost.push(id));
    const t0 = Date.now();
    const res = await b.takeOver(ID);
    expect(res).toEqual({ ok: true });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(b.state(ID)).toBe("held");
    // The old holder's lock rejected with AbortError: read-only, told about the loss (it keeps what it holds).
    expect(a.state(ID)).toBe("moved");
    expect(lost).toEqual([ID]);
  });

  it("a write in flight that ends in time: the take over still succeeds", async () => {
    const { a, b } = setup();
    await a.claim(ID).ready;
    await b.claim(ID).ready;
    a.addYieldHook(() => ({ busy: true, done: new Promise<void>((r) => setTimeout(r, 40)) }));
    expect(await b.takeOver(ID)).toEqual({ ok: true });
    expect(b.state(ID)).toBe("held");
  });

  it("a write in flight that does not end in time: nothing is forced, a notice reason and a focus request", async () => {
    const { a, b, sent } = setup({ busyMs: 40 });
    await a.claim(ID).ready;
    await b.claim(ID).ready;
    a.addYieldHook(() => ({ busy: true, done: new Promise<void>(() => undefined) }));
    const res = await b.takeOver(ID);
    expect(res).toEqual({ ok: false, reason: "busy" });
    expect(b.state(ID)).not.toBe("held");
    expect(sent.some((m) => m.type === "focus" && m.noteId === ID)).toBe(true);
  });

  it("a holder that cannot write keeps the note and says so", async () => {
    const { a, b, sent } = setup();
    await a.claim(ID).ready;
    await b.claim(ID).ready;
    a.addYieldHook(() => ({ busy: false, done: Promise.reject(new Error("disk")) }));
    expect(await b.takeOver(ID)).toEqual({ ok: false, reason: "failed" });
    expect(a.state(ID)).toBe("held");
    expect(sent.some((m) => m.type === "focus")).toBe(true);
  });

  it("a note that is free is taken without any negotiation", async () => {
    const { a, b, sent } = setup();
    const c = await a.claim(ID).ready;
    expect(c).toBe("held");
    const claimB = b.claim("01ARZ3NDEKTSV4RRFFQ69G5FAW");
    expect(await claimB.ready).toBe("held");
    expect(sent).toEqual([]);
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
