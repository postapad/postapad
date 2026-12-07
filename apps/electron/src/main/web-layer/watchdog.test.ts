import { describe, expect, it } from "vitest";
import {
  bootTimeoutMs,
  createWatchdog,
  DEFAULT_BOOT_TIMEOUT_MS,
  type BootFailure,
  type Timers,
} from "./watchdog";

const ID = "1.2.0+0123456789ab";

/** A fake clock: timers fire only when the test advances time. */
function fakeClock() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = {
    set: (fn, ms) => {
      const h = next++;
      pending.set(h, { at: now + ms, fn });
      return h;
    },
    clear: (h) => {
      pending.delete(h as number);
    },
  };
  return {
    timers,
    pending: () => pending.size,
    advance(ms: number) {
      now += ms;
      for (const [h, t] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at > now || !pending.has(h)) continue;
        pending.delete(h);
        t.fn();
      }
    },
  };
}

function rig(probation: string | null = ID) {
  const clock = fakeClock();
  const fails: { id: string; reason: BootFailure }[] = [];
  let current = probation;
  let served = probation;
  const dog = createWatchdog({
    timeoutMs: 30_000,
    probation: () => current,
    served: () => served,
    onFail: (id, reason) => {
      fails.push({ id, reason });
      current = null; // the rollback clears probation
    },
    timers: clock.timers,
  });
  return {
    dog,
    clock,
    fails,
    setProbation: (p: string | null) => {
      current = p;
    },
    setServed: (id: string | null) => {
      served = id;
    },
  };
}

describe("boot watchdog", () => {
  it("does not watch when no layer is on probation (embedded or booted before)", () => {
    const r = rig(null);
    r.dog.arm(1);
    expect(r.dog.armed()).toBe(0);
    r.clock.advance(60_000);
    expect(r.fails).toEqual([]);
    r.dog.pageFailed(1);
    expect(r.fails).toEqual([]);
  });

  it("clears on booted: no timer left, no failure later", () => {
    const r = rig();
    r.dog.arm(1);
    r.dog.arm(2);
    expect(r.dog.armed()).toBe(2);
    expect(r.dog.booted(1)).toEqual({ layer: ID, confirm: true, late: false });
    // The first success clears every window of that layer.
    expect(r.dog.armed()).toBe(0);
    expect(r.clock.pending()).toBe(0);
    r.clock.advance(60_000);
    r.dog.pageFailed(2);
    r.dog.windowFailed(2, "render-gone");
    expect(r.fails).toEqual([]);
  });

  it("fails at once on bootFailed from the page, a renderer crash or a failed load", () => {
    const a = rig();
    a.dog.arm(1);
    a.dog.pageFailed(1);
    expect(a.fails).toEqual([{ id: ID, reason: "page" }]);
    expect(a.clock.pending()).toBe(0);

    const b = rig();
    b.dog.arm(1);
    b.dog.windowFailed(1, "render-gone");
    expect(b.fails).toEqual([{ id: ID, reason: "render-gone" }]);

    const c = rig();
    c.dog.arm(1);
    c.dog.windowFailed(1, "load-failed");
    expect(c.fails).toEqual([{ id: ID, reason: "load-failed" }]);
  });

  it("ignores failures of another layer and of windows it does not watch", () => {
    const r = rig();
    r.dog.pageFailed(5);
    r.dog.windowFailed(5, "render-gone");
    r.setServed(null);
    r.dog.arm(6); // served by the embedded layer
    r.dog.pageFailed(6);
    expect(r.fails).toEqual([]);
  });

  it("attributes a report to the layer that served the window, not to the one served now", () => {
    const OLD = "1.1.0+0123456789ab";
    const r = rig(null);
    r.setServed(OLD);
    r.dog.arm(1); // a page of the old layer
    // The new layer becomes active and on probation; window 1 has not reloaded yet.
    r.setServed(ID);
    r.setProbation(ID);
    expect(r.dog.layerOf(1)).toBe(OLD);
    expect(r.dog.booted(1)).toEqual({ layer: OLD, confirm: false, late: false });
    r.dog.pageFailed(1);
    expect(r.fails).toEqual([]);
    // Its reload is served by the new layer: from now on it speaks for that one.
    r.dog.arm(1);
    expect(r.dog.booted(1)).toEqual({ layer: ID, confirm: true, late: false });
    r.dog.disarm(1);
    expect(r.dog.layerOf(1)).toBeUndefined();
  });

  it("fires the backstop after the timeout without booted, once per layer", () => {
    const r = rig();
    r.dog.arm(1);
    r.dog.arm(2);
    r.clock.advance(29_999);
    expect(r.fails).toEqual([]);
    r.clock.advance(1);
    expect(r.fails).toEqual([{ id: ID, reason: "timeout" }]);
    expect(r.clock.pending()).toBe(0);
  });

  it("ignores a late booted after the timer fired", () => {
    const r = rig();
    r.dog.arm(1);
    r.clock.advance(30_000);
    r.setProbation(ID); // even while the rollback is still queued
    expect(r.dog.booted(1)).toMatchObject({ confirm: false, late: true });
    r.dog.pageFailed(1);
    expect(r.fails).toHaveLength(1);
  });

  it("restarts the timer on a new navigation and stops it when the window closes", () => {
    const r = rig();
    r.dog.arm(1);
    r.clock.advance(20_000);
    r.dog.arm(1); // reload: a fresh 30 s
    r.clock.advance(20_000);
    expect(r.fails).toEqual([]);
    r.dog.disarm(1);
    r.clock.advance(60_000);
    expect(r.fails).toEqual([]);
    expect(r.dog.armed()).toBe(0);
  });

  it("does not let a failure in another window override a layer that booted", () => {
    const r = rig();
    r.dog.arm(1);
    r.dog.booted(1);
    r.dog.arm(2);
    expect(r.dog.armed()).toBe(0);
    r.dog.pageFailed(2);
    expect(r.fails).toEqual([]);
  });

  it("takes the test timeout only in an unpackaged app", () => {
    expect(bootTimeoutMs(false, { POSTAPAD_BOOT_TIMEOUT_MS: "5000" })).toBe(5000);
    expect(bootTimeoutMs(true, { POSTAPAD_BOOT_TIMEOUT_MS: "5000" })).toBe(DEFAULT_BOOT_TIMEOUT_MS);
    expect(bootTimeoutMs(false, {})).toBe(30_000);
    for (const bad of ["", "x", "-1", "5e3", "10", "99999999"])
      expect(bootTimeoutMs(false, { POSTAPAD_BOOT_TIMEOUT_MS: bad })).toBe(30_000);
  });
});
