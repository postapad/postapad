import { afterEach, describe, expect, it } from "vitest";
import { getCommand, resetRegistryForTests } from "../../commands/registry";
import type { GateSource } from "../gate";
import { registerSkillCommands } from "./commands";
import { isSkillsDialogOpen, setSkillsDialogOpen } from "./ui";

function source(initial: boolean): GateSource & { set(v: boolean): void } {
  let open = initial;
  const subs = new Set<() => void>();
  return {
    isAvailable: () => open,
    subscribe: (fn) => (subs.add(fn), () => subs.delete(fn)),
    set(v) {
      open = v;
      subs.forEach((f) => f());
    },
  };
}

afterEach(() => {
  resetRegistryForTests();
  setSkillsDialogOpen(false);
});

describe("skills command", () => {
  it("exists only while the gate is open and closes the dialog when the gate closes", () => {
    const s = source(false);
    const dispose = registerSkillCommands(s);
    expect(getCommand("ai.skills")).toBeUndefined();
    s.set(true);
    void getCommand("ai.skills")?.run();
    expect(isSkillsDialogOpen()).toBe(true);
    s.set(false);
    expect(getCommand("ai.skills")).toBeUndefined();
    expect(isSkillsDialogOpen()).toBe(false);
    dispose();
  });
});
