import { describe, expect, it } from "vitest";
import { collectProductionPackages, resolveLockKey } from "./production-tree.mjs";

const lock = {
  lockfileVersion: 3,
  packages: {
    "": { name: "root", devDependencies: { typescript: "^5" } },
    "apps/web": {
      dependencies: { "@ws/core": "*", preact: "^10", host: "^1", "host-opt": "^1" },
      optionalDependencies: { opt: "^1" },
      devDependencies: { vite: "^5" },
    },
    "packages/core": { dependencies: { "dep-a": "^1" } },
    "node_modules/@ws/core": { resolved: "packages/core", link: true },
    "node_modules/preact": { version: "10.0.0", license: "MIT" },
    "node_modules/dep-a": { version: "1.2.0", license: "ISC", dependencies: { "dep-b": "^2" } },
    "node_modules/dep-a/node_modules/dep-b": { version: "2.0.0", license: "MIT" },
    "node_modules/dep-b": { version: "1.0.0", license: "GPL-3.0" },
    "node_modules/vite": {
      version: "5.0.0",
      dev: true,
      license: "MIT",
      dependencies: { rollup: "^4" },
    },
    "node_modules/rollup": { version: "4.0.0", dev: true, license: "MIT" },
    "node_modules/opt": { version: "1.0.0", optional: true, license: "MIT" },
    "node_modules/peer-x": { version: "1.0.0", license: "MIT" },
    "node_modules/host": {
      version: "1.0.0",
      license: "MIT",
      peerDependencies: { "peer-x": "*", "peer-missing": "*" },
      peerDependenciesMeta: { "peer-missing": { optional: true } },
    },
    "node_modules/host-opt": {
      version: "1.0.0",
      license: "MIT",
      optionalDependencies: { gone: "*" },
    },
  },
};

describe("resolveLockKey", () => {
  it("prefers nested node_modules, then walks up to the root", () => {
    expect(resolveLockKey(lock.packages, "node_modules/dep-a", "dep-b")).toBe(
      "node_modules/dep-a/node_modules/dep-b",
    );
    expect(resolveLockKey(lock.packages, "node_modules/preact", "dep-b")).toBe(
      "node_modules/dep-b",
    );
    expect(resolveLockKey(lock.packages, "apps/web", "preact")).toBe("node_modules/preact");
    expect(resolveLockKey(lock.packages, "apps/web", "nope")).toBeNull();
  });
});

describe("collectProductionPackages", () => {
  const keys = collectProductionPackages(lock).map((p) => p.key);

  it("includes packages reachable from workspaces, transitively", () => {
    expect(keys).toEqual(
      expect.arrayContaining([
        "node_modules/preact",
        "node_modules/dep-a",
        "node_modules/dep-a/node_modules/dep-b",
        "node_modules/peer-x",
        "node_modules/host",
        "node_modules/host-opt",
        "node_modules/opt",
      ]),
    );
  });

  it("excludes dev-only packages, links and optional packages that are not installed", () => {
    expect(keys).not.toContain("node_modules/dep-b");
    expect(keys).not.toContain("node_modules/vite");
    expect(keys).not.toContain("node_modules/rollup");
    expect(keys).not.toContain("node_modules/@ws/core");
    expect(keys).toContain("node_modules/opt");
    expect(keys).not.toContain("node_modules/gone");
  });

  it("reports name and version", () => {
    const dep = collectProductionPackages(lock).find(
      (p) => p.key === "node_modules/dep-a/node_modules/dep-b",
    );
    expect(dep).toMatchObject({ name: "dep-b", version: "2.0.0" });
  });

  it("throws when a required dependency is missing from the lock", () => {
    const broken = { packages: { "": { dependencies: { missing: "^1" } } } };
    expect(() => collectProductionPackages(broken)).toThrow(/missing/);
  });

  it("rejects lock files without a packages map", () => {
    expect(() => collectProductionPackages({ lockfileVersion: 1 })).toThrow(/packages/);
  });
});
