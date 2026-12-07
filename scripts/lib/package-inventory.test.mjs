import { describe, expect, it } from "vitest";
import { runtimePackageList } from "./package-inventory.mjs";

const lock = {
  packages: {
    "": { name: "root", workspaces: ["apps/*", "packages/*"] },
    "apps/web": {
      name: "@postapad/web",
      dependencies: { a: "^1", "@s/b": "^1", "@postapad/core": "*" },
      devDependencies: { dev: "1" },
    },
    "packages/core": { name: "@postapad/core", dependencies: { never: "1" } },
    "node_modules/@postapad/core": { resolved: "packages/core", link: true },
    "node_modules/a": { version: "1.0.0", dependencies: { c: "^1" } },
    "node_modules/@s/b": { version: "1.2.0", dependencies: { c: "^2" } },
    "node_modules/c": { version: "1.5.0" },
    "node_modules/@s/b/node_modules/c": { version: "2.0.0" },
    "node_modules/dev": { version: "1.0.0" },
    "node_modules/never": { version: "9.9.9" },
  },
};

describe("runtimePackageList", () => {
  it("lists sorted unique name@version of the web runtime tree, with nested versions", () => {
    expect(runtimePackageList(lock)).toEqual(["@s/b@1.2.0", "a@1.0.0", "c@1.5.0", "c@2.0.0"]);
  });
  it("leaves out dev dependencies and workspace packages", () => {
    const list = runtimePackageList(lock).join(" ");
    expect(list).not.toContain("dev@");
    expect(list).not.toContain("never@");
    expect(list).not.toContain("@postapad");
  });
});
