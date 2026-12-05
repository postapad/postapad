import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCliBin } from "./cli-bin.mjs";

const root = join("repo", "root");
const built = join(root, "target", "debug", "postapad");

function fakeSpawn(result) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return result;
  };
  return { spawn, calls };
}

describe("resolveCliBin", () => {
  it("always runs cargo build first and returns the fresh debug binary", () => {
    const { spawn, calls } = fakeSpawn({ status: 0 });
    const bin = resolveCliBin({
      root,
      platform: "linux",
      spawn,
      exists: (p) => p === built,
      env: {},
    });
    expect(bin).toBe(built);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe("cargo");
    expect(calls[0].args).toEqual(["build", "-p", "postapad-cli", "--locked"]);
    expect(calls[0].opts.stdio).toBe("inherit");
    expect(calls[0].opts.cwd).toBe(root);
  });

  it("uses postapad.exe on Windows", () => {
    const exe = join(root, "target", "debug", "postapad.exe");
    const { spawn } = fakeSpawn({ status: 0 });
    expect(
      resolveCliBin({ root, platform: "win32", spawn, exists: (p) => p === exe, env: {} }),
    ).toBe(exe);
  });

  it("fails with a clear message when cargo is missing", () => {
    const err = Object.assign(new Error("spawn cargo ENOENT"), { code: "ENOENT" });
    const { spawn } = fakeSpawn({ error: err, status: null });
    expect(() =>
      resolveCliBin({ root, platform: "linux", spawn, exists: () => true, env: {} }),
    ).toThrow(/cargo was not found on PATH/);
  });

  it("surfaces a failed cargo build instead of using an old binary", () => {
    const { spawn } = fakeSpawn({ status: 101 });
    expect(() =>
      resolveCliBin({ root, platform: "linux", spawn, exists: () => true, env: {} }),
    ).toThrow(/cargo build -p postapad-cli failed \(exit 101\)/);
  });

  it("takes an explicit binary as given and does not build", () => {
    const { spawn, calls } = fakeSpawn({ status: 0 });
    const bin = resolveCliBin({
      explicit: "bin/postapad",
      root,
      platform: "linux",
      spawn,
      exists: () => true,
      env: {},
    });
    expect(bin).toBe("bin/postapad");
    expect(calls).toHaveLength(0);
  });

  it("honours POSTAPAD_BIN without building", () => {
    const { spawn, calls } = fakeSpawn({ status: 0 });
    expect(
      resolveCliBin({
        root,
        platform: "linux",
        spawn,
        exists: () => true,
        env: { POSTAPAD_BIN: "/opt/postapad" },
      }),
    ).toBe("/opt/postapad");
    expect(calls).toHaveLength(0);
  });

  it("throws when an explicit binary does not exist", () => {
    const { spawn } = fakeSpawn({ status: 0 });
    expect(() =>
      resolveCliBin({
        explicit: "nope",
        root,
        platform: "linux",
        spawn,
        exists: () => false,
        env: {},
      }),
    ).toThrow(/not found at nope/);
  });
});
