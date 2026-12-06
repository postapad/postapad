import { afterEach, describe, expect, it } from "vitest";
import { getCommand, resetRegistryForTests } from "../commands/registry";
import { fakeDesktop } from "../desktop/fake-api";
import { resetPlatformForTests } from "../platform";
import {
  PROFILE_CHIP,
  PROFILE_MANAGE,
  PROFILE_NEW,
  profileUrl,
  registerProfileCommands,
} from "./commands";

describe("profileUrl", () => {
  it("adds the profile and drops the old search and hash", () => {
    expect(
      profileUrl("01ARZ3NDEKTSV4RRFFQ69G5FAV", "https://x.test/app/?profile=OTHER&q=1#n"),
    ).toBe("https://x.test/app/?profile=01ARZ3NDEKTSV4RRFFQ69G5FAV");
  });
  it("leaves the default profile without a parameter", () => {
    expect(profileUrl("default", "https://x.test/app/?profile=OTHER")).toBe("https://x.test/app/");
  });
  it("names the default profile when asked, so a new window does not inherit the opener's profile", () => {
    expect(profileUrl("default", "https://x.test/app/?profile=OTHER", true)).toBe(
      "https://x.test/app/?profile=default",
    );
  });
});

describe("registerProfileCommands", () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).postapadDesktop;
    resetPlatformForTests();
    resetRegistryForTests();
  });
  it("registers the profile commands in the browser", () => {
    resetPlatformForTests();
    registerProfileCommands();
    for (const id of [PROFILE_CHIP, PROFILE_NEW, PROFILE_MANAGE])
      expect(getCommand(id)).toBeDefined();
  });
  it("registers none of them in the desktop app (one vault folder, no profiles)", () => {
    (globalThis as Record<string, unknown>).postapadDesktop = fakeDesktop().api;
    resetPlatformForTests();
    registerProfileCommands();
    for (const id of [PROFILE_CHIP, PROFILE_NEW, PROFILE_MANAGE])
      expect(getCommand(id)).toBeUndefined();
  });
});
