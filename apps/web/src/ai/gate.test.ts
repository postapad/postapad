import { describe, expect, it, vi } from "vitest";
import { whenAiAvailable, type GateSource } from "./gate";

function source(initial: boolean): GateSource & { set(v: boolean): void; poke(): void } {
  let open = initial;
  const subs = new Set<() => void>();
  return {
    isAvailable: () => open,
    subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)),
    set(v) {
      open = v;
      subs.forEach((f) => f());
    },
    poke: () => subs.forEach((f) => f()),
  };
}

describe("whenAiAvailable", () => {
  it("registers nothing while closed, registers on open, unregisters on close", () => {
    const s = source(false);
    const off = vi.fn();
    const register = vi.fn(() => off);
    whenAiAvailable(register, s);
    expect(register).not.toHaveBeenCalled();
    s.set(true);
    expect(register).toHaveBeenCalledTimes(1);
    s.poke(); // unrelated settings change
    expect(register).toHaveBeenCalledTimes(1);
    s.set(false);
    expect(off).toHaveBeenCalledTimes(1);
    s.set(true);
    expect(register).toHaveBeenCalledTimes(2);
  });

  it("registers immediately when already open and dispose unregisters", () => {
    const s = source(true);
    const a = vi.fn();
    const b = vi.fn();
    const dispose = whenAiAvailable(() => [a, b], s);
    dispose();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    s.set(false);
    s.set(true);
    expect(a).toHaveBeenCalledTimes(1); // disposed: no longer listening
  });

  it("works with the command registry", async () => {
    const { registerCommand, getCommand, resetRegistryForTests } =
      await import("../commands/registry");
    resetRegistryForTests();
    const s = source(false);
    whenAiAvailable(
      () => registerCommand({ id: "ai.test", title: () => "x", run: () => undefined }),
      s,
    );
    expect(getCommand("ai.test")).toBeUndefined();
    s.set(true);
    expect(getCommand("ai.test")).toBeDefined();
    s.set(false);
    expect(getCommand("ai.test")).toBeUndefined();
    resetRegistryForTests();
  });
});
