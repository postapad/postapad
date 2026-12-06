import { describe, expect, it } from "vitest";
import { createReloadCoordinator, TOKEN_RE } from "./coordinator";

function rig(ids: number[]) {
  const sent: { id: number; token: string }[] = [];
  let open = [...ids];
  let n = 0;
  const c = createReloadCoordinator({
    appWindows: () => open.map((id) => ({ id, prepare: (token) => sent.push({ id, token }) })),
    newToken: () => (++n).toString(16).padStart(16, "0"),
  });
  for (const id of ids) c.booted(id);
  const waits: number[] = [];
  let done = false;
  const start = () => {
    done = false;
    void c
      .flush((w) => waits.push(w))
      .then(() => {
        done = true;
      });
  };
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));
  return {
    c,
    sent,
    waits,
    start,
    tick,
    done: () => done,
    close: (id: number) => {
      open = open.filter((x) => x !== id);
    },
  };
}

describe("reload coordinator", () => {
  it("uses random 16-hex tokens by default", async () => {
    const sent: string[] = [];
    const c = createReloadCoordinator({
      appWindows: () => [{ id: 1, prepare: (t) => sent.push(t) }],
    });
    c.booted(1);
    const p = c.flush();
    expect(sent[0]).toMatch(TOKEN_RE);
    c.prepared(1, sent[0] ?? "");
    await p;
  });

  it("resolves once every window prepared, reporting the windows left", async () => {
    const r = rig([1, 2]);
    r.start();
    expect(r.sent.map((s) => s.id)).toEqual([1, 2]);
    const token = r.sent[0]?.token ?? "";
    expect(r.waits).toEqual([2]);
    r.c.prepared(1, token);
    await r.tick();
    expect(r.done()).toBe(false);
    expect(r.waits).toEqual([2, 1]);
    r.c.prepared(1, token); // a repeat changes nothing
    expect(r.c.waiting()).toBe(1);
    r.c.prepared(2, token);
    await r.tick();
    expect(r.done()).toBe(true);
    expect(r.c.waiting()).toBe(0);
  });

  it("counts a closed, crashed or navigated window as done", async () => {
    const r = rig([1, 2, 3]);
    r.start();
    r.c.gone(1);
    r.c.gone(2);
    await r.tick();
    expect(r.done()).toBe(false);
    r.c.gone(3);
    await r.tick();
    expect(r.done()).toBe(true);
  });

  it("ignores a stale or foreign token", async () => {
    const r = rig([1]);
    r.start();
    const first = r.sent[0]?.token ?? "";
    r.c.applyAnyway();
    await r.tick();
    r.start();
    const second = r.sent[1]?.token ?? "";
    expect(second).not.toBe(first);
    r.c.prepared(1, first);
    r.c.prepared(1, "ffffffffffffffff");
    await r.tick();
    expect(r.done()).toBe(false);
    r.c.prepared(1, second);
    await r.tick();
    expect(r.done()).toBe(true);
    // After the round, late answers are no-ops.
    r.c.prepared(1, second);
    expect(r.c.waiting()).toBe(0);
  });

  it("ends the wait when the user reloads anyway", async () => {
    const r = rig([1, 2]);
    r.start();
    r.c.prepared(1, r.sent[0]?.token ?? "");
    r.c.applyAnyway();
    await r.tick();
    expect(r.done()).toBe(true);
    r.c.applyAnyway(); // no round: nothing happens
  });

  it("resolves at once without app windows, and does not wait for a page that has not booted", async () => {
    const none = rig([]);
    none.start();
    await none.tick();
    expect(none.done()).toBe(true);

    const r = rig([1]);
    r.c.gone(1); // the page navigated: the new one has not reported `booted`
    r.start();
    await r.tick();
    expect(r.done()).toBe(true);
    expect(r.sent).toEqual([]);
    r.c.booted(1);
    r.start();
    await r.tick();
    expect(r.done()).toBe(false);
    expect(r.sent).toHaveLength(1);
  });

  it("does not wait for a window that closed before the round", async () => {
    const r = rig([1, 2]);
    r.close(2);
    r.start();
    expect(r.sent.map((s) => s.id)).toEqual([1]);
    r.c.prepared(1, r.sent[0]?.token ?? "");
    await r.tick();
    expect(r.done()).toBe(true);
  });
});
