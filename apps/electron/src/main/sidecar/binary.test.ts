import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { sidecarBinaryPath } from "./binary";

const base = { resourcesPath: "/res", mainDir: "/repo/apps/electron/dist/main" };

describe("sidecar binary path", () => {
  it("is resources/bin when packaged, ignoring any override", () => {
    expect(
      sidecarBinaryPath({ ...base, packaged: true, platform: "win32", override: "/x/other" }),
    ).toBe(join("/res", "bin", "postapad.exe"));
    expect(
      sidecarBinaryPath({ ...base, packaged: true, platform: "linux", override: undefined }),
    ).toBe(join("/res", "bin", "postapad"));
  });
  it("is the cargo output unpackaged, or the override", () => {
    expect(
      sidecarBinaryPath({ ...base, packaged: false, platform: "win32", override: undefined }),
    ).toBe(resolve("/repo", "target", "debug", "postapad.exe"));
    expect(
      sidecarBinaryPath({ ...base, packaged: false, platform: "linux", override: "/o/pp" }),
    ).toBe(resolve("/o/pp"));
  });
});
