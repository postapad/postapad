import { describe, expect, it } from "vitest";
import { shellAllowsCamera, shellAllowsRelay } from "../src/platform/shell-features";

describe("shell feature detection", () => {
  it("allows relay and camera in a browser", () => {
    expect(shellAllowsRelay(null)).toBe(true);
    expect(shellAllowsCamera(null)).toBe(true);
  });
  it("hides both on a desktop shell older than 9", () => {
    expect(shellAllowsRelay(8)).toBe(false);
    expect(shellAllowsCamera(8)).toBe(false);
    expect(shellAllowsRelay(4)).toBe(false);
  });
  it("allows both from shell 9", () => {
    expect(shellAllowsRelay(9)).toBe(true);
    expect(shellAllowsCamera(9)).toBe(true);
    expect(shellAllowsRelay(10)).toBe(true);
  });
});
