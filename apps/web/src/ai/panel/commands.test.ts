import { afterEach, describe, expect, it } from "vitest";
import {
  getCommand,
  keyBindings,
  listMenus,
  menuEntries,
  resetRegistryForTests,
} from "../../commands/registry";
import type { GateSource } from "../gate";
import { AI_COMMANDS, AI_MENU, registerAiCommands } from "./commands";
import { isAiPanelVisible, resetAiPanelStateForTests, setAiPanelVisible } from "./state";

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
  resetAiPanelStateForTests();
});

const aiBindings = () => keyBindings().filter((b) => b.id.startsWith("ai."));

describe("AI commands", () => {
  it("do not exist while AI is off: no command, menu or shortcut", () => {
    const dispose = registerAiCommands(source(false));
    for (const id of AI_COMMANDS) expect(getCommand(id)).toBeUndefined();
    expect(listMenus().some((m) => m.id === AI_MENU)).toBe(false);
    expect(aiBindings()).toEqual([]);
    dispose();
  });

  it("appear when the gate opens and vanish, with the panel, when it closes", () => {
    const s = source(false);
    const dispose = registerAiCommands(s);
    s.set(true);
    for (const id of AI_COMMANDS) expect(getCommand(id)).toBeDefined();
    expect(listMenus().some((m) => m.id === AI_MENU)).toBe(true);
    expect(menuEntries(AI_MENU).length).toBeGreaterThan(0);
    expect(aiBindings().length).toBeGreaterThan(0);
    void getCommand("ai.togglePanel")?.run();
    expect(isAiPanelVisible()).toBe(true);
    s.set(false);
    for (const id of AI_COMMANDS) expect(getCommand(id)).toBeUndefined();
    expect(menuEntries(AI_MENU)).toEqual([]);
    expect(aiBindings()).toEqual([]);
    expect(isAiPanelVisible()).toBe(false);
    s.set(true); // re-opening registers once, not twice
    expect(menuEntries(AI_MENU).filter((e) => e.command?.id === "ai.ask")).toHaveLength(1);
    dispose();
    setAiPanelVisible(false);
  });
});
