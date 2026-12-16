import { describe, expect, it } from "vitest";
import { isSettingsDialogOpen, takeRequestedSettingsCategory } from "../settings/ui";
import { getPluginSettingsTarget, openPluginSettings, settingsOpenDecision } from "./settings-nav";
import { isToolbarShown, pruneToolbarOff, setToolbarShown } from "./toolbar";
import { setSettingsDialogOpen } from "../settings/ui";

describe("settings.open decision", () => {
  const base = { surface: "view", focused: true, alreadyShown: false } as const;
  it("opens for a focused visible frame", () => {
    expect(settingsOpenDecision(base)).toBe("open");
    expect(settingsOpenDecision({ ...base, surface: "slot" })).toBe("open");
  });
  it("declines a background frame and a frame without focus", () => {
    expect(settingsOpenDecision({ ...base, surface: "background" })).toBe("declined");
    expect(settingsOpenDecision({ ...base, focused: false })).toBe("declined");
  });
  it("does nothing when the page is already shown", () => {
    expect(settingsOpenDecision({ ...base, alreadyShown: true })).toBe("noop");
  });
});

describe("settings page navigation", () => {
  it("is forgotten when the dialog closes, with an unclaimed category request", () => {
    openPluginSettings("some-plugin");
    expect(isSettingsDialogOpen()).toBe(true);
    expect(getPluginSettingsTarget()).toBe("some-plugin");
    setSettingsDialogOpen(false);
    expect(getPluginSettingsTarget()).toBeNull();
    expect(takeRequestedSettingsCategory()).toBeNull();
  });
});

describe("hidden toolbar buttons", () => {
  it("are forgotten with the uninstalled plugin only", () => {
    setToolbarShown("plugin.gone.inbox", false);
    setToolbarShown("plugin.kept.inbox", false);
    pruneToolbarOff("gone");
    expect(isToolbarShown("plugin.gone.inbox")).toBe(true);
    expect(isToolbarShown("plugin.kept.inbox")).toBe(false);
    setToolbarShown("plugin.kept.inbox", true);
  });
});
