import { describe, expect, it } from "vitest";
import { fakeDesktop } from "../src/desktop/fake-api";
import { gitBackupAvailable } from "../src/git/available";
import { selectPlatform } from "../src/platform";
import { DESKTOP_GLOBAL } from "@postapad/core";

describe("git backup availability", () => {
  it("is on for the web build", () => {
    expect(gitBackupAvailable(selectPlatform({}))).toBe(true);
  });

  it("is on for a shell with the github group and off for one without it", () => {
    const now = fakeDesktop();
    expect(gitBackupAvailable(selectPlatform({ [DESKTOP_GLOBAL]: now.api }))).toBe(true);
    const old = fakeDesktop({ shellApi: 5 });
    expect("github" in old.api).toBe(false);
    const bridge = selectPlatform({ [DESKTOP_GLOBAL]: old.api });
    expect(bridge.desktop).not.toBeNull();
    expect(gitBackupAvailable(bridge)).toBe(false);
  });
});
