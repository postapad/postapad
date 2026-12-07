import { describe, expect, it } from "vitest";
import type { DesktopInfo } from "@postapad/core";
import { commitLink, desktopFacts, displayVersion, formatBuildTime, shortCommit } from "./info";

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("commit", () => {
  it("shortens a sha and links to its commit page", () => {
    expect(shortCommit(SHA.toUpperCase())).toBe("0123456");
    expect(commitLink(SHA)).toEqual({
      short: "0123456",
      url: `https://github.com/postapad/postapad/commit/${SHA}`,
    });
  });
  it("is null when the commit is not known", () => {
    expect(commitLink("")).toBeNull();
    expect(commitLink("unknown")).toBeNull();
  });
});

describe("formatBuildTime", () => {
  it("shows date, minute and zone", () => {
    expect(formatBuildTime("2026-12-07T11:40:12+09:00")).toBe("2026-12-07 11:40 +09:00");
    expect(formatBuildTime("2026-12-07T02:40:12Z")).toBe("2026-12-07 02:40 UTC");
    expect(formatBuildTime("2026-12-07T02:40")).toBe("2026-12-07 02:40");
  });
  it("is empty for anything else", () => {
    expect(formatBuildTime("")).toBe("");
    expect(formatBuildTime("yesterday")).toBe("");
  });
});

describe("displayVersion", () => {
  it("falls back to dev", () => {
    expect(displayVersion("")).toBe("dev");
    expect(displayVersion("0.105.0")).toBe("0.105.0");
  });
});

describe("desktopFacts", () => {
  const base: DesktopInfo = {
    shell: "0.1.0",
    web: "0.105.0",
    sidecar: "0.3.0",
    sidecarApi: 2,
    electron: "40.0.0",
    os: "windows",
    arch: "x64",
  };
  it("maps the shell info", () => {
    expect(desktopFacts(base)).toEqual({
      shell: "0.1.0",
      engine: "0.3.0",
      electron: "40.0.0",
      system: "windows / x64",
    });
    expect(desktopFacts({ ...base, sidecar: null }).engine).toBe("-");
  });
});
