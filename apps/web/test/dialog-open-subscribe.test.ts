// A UI-state hook must not miss an update that lands between its render and its subscription.
// Preact is replaced by a tiny stand-in (the test environment has no DOM): useState keeps slots,
// useEffect collects effects that the test runs by hand after the first render.
import { describe, expect, it, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  slots: [] as { v: unknown }[],
  idx: 0,
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- mirrors Preact's EffectCallback type
  effects: [] as (() => void | (() => void))[],
  rerender: null as null | (() => void),
}));

vi.mock("preact/hooks", () => ({
  useState: (init: unknown) => {
    const i = h.idx++;
    h.slots[i] ??= { v: init };
    const slot = h.slots[i];
    const set = (next: unknown) => {
      const value = typeof next === "function" ? (next as (p: unknown) => unknown)(slot.v) : next;
      if (value === slot.v) return;
      slot.v = value;
      h.rerender?.();
    };
    return [slot.v, set];
  },
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- mirrors Preact's EffectCallback type
  useEffect: (fn: () => void | (() => void)) => {
    h.effects.push(fn);
  },
}));

import { setShortcutsOpen, useShortcutsOpen } from "../src/commands/ui";

/** Renders a hook once, returns its value and the effects that a real render would commit. */
function renderOnce<T>(hook: () => T): {
  value: () => T;
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- mirrors Preact's EffectCallback type
  effects: (() => void | (() => void))[];
} {
  let value: T;
  const run = () => {
    h.idx = 0;
    h.effects = [];
    value = hook();
    return h.effects;
  };
  const effects = run();
  h.rerender = () => void run();
  return { value: () => value, effects };
}

describe("useShortcutsOpen", () => {
  beforeEach(() => {
    setShortcutsOpen(false);
    h.slots.length = 0;
    h.rerender = null;
  });

  it("picks up a change that happens between the render and the subscription", () => {
    const r = renderOnce(useShortcutsOpen);
    expect(r.value()).toBe(false);

    // Update lands after the render but before the effect subscribes.
    setShortcutsOpen(true);
    for (const fn of r.effects) fn();

    expect(r.value()).toBe(true);
    setShortcutsOpen(false);
  });
});
