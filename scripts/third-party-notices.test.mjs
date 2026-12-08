import { describe, expect, it } from "vitest";
import {
  loadNotices,
  ossList,
  pickLicenseFile,
  renderNotices,
  shippedPackages,
} from "./third-party-notices.mjs";

const lock = {
  packages: {
    "": { dependencies: { "@postapad/web": "*" } },
    "apps/web": { name: "@postapad/web", dependencies: { a: "1", "@postapad/core": "*" } },
    "apps/electron": { dependencies: { electron: "1" } },
    "packages/core": { name: "@postapad/core", dependencies: { z: "1" } },
    "node_modules/@postapad/core": { resolved: "packages/core", link: true },
    "node_modules/a": { version: "1.0.0", dependencies: { b: "1" } },
    "node_modules/b": { version: "2.0.0" },
    "node_modules/electron": { version: "9.0.0" },
    "node_modules/z": { version: "1.0.0" },
  },
};

describe("pickLicenseFile", () => {
  it("prefers the plain name and ignores other files", () => {
    expect(pickLicenseFile(["README.md", "LICENSE-MIT", "LICENSE", "index.js"])).toBe("LICENSE");
    expect(pickLicenseFile(["license.md", "LICENSE-APACHE"])).toBe("license.md");
    expect(pickLicenseFile(["COPYING"])).toBe("COPYING");
    expect(pickLicenseFile(["README.md", "licenses.json"])).toBeNull();
  });
});

describe("shippedPackages", () => {
  it("walks only the web workspace and skips workspace packages", () => {
    expect(shippedPackages(lock).map((p) => p.name)).toEqual(["a", "b"]);
  });
});

describe("ossList / renderNotices", () => {
  const pkgs = [
    { name: "b", version: "2.0.0", license: "ISC", text: "ISC text\n" },
    { name: "a", version: "1.0.0", license: "MIT", text: "MIT text" },
  ];
  it("sorts by name", () => {
    expect(ossList(pkgs).map((p) => p.name)).toEqual(["a", "b"]);
    expect(Object.keys(ossList(pkgs)[0])).toEqual(["name", "version", "license"]);
  });
  it("renders every package, the font, and is deterministic", () => {
    const text = renderNotices({ packages: pkgs, fontText: "OFL text" });
    expect(text).toContain("a 1.0.0 (MIT)");
    expect(text).toContain("b 2.0.0 (ISC)");
    expect(text).toContain("MIT text");
    expect(text).toContain("Pretendard");
    expect(text.indexOf("a 1.0.0")).toBeLessThan(text.indexOf("b 2.0.0"));
    expect(renderNotices({ packages: [...pkgs].reverse(), fontText: "OFL text" })).toBe(text);
  });
});

describe("loadNotices", () => {
  const files = {
    "/r/node_modules/a/package.json": '{"version":"1.0.0","license":"MIT"}',
    "/r/node_modules/a/LICENSE": "A licence",
    "/r/node_modules/b/package.json": '{"version":"2.0.0","license":"ISC"}',
    "/r/node_modules/b/LICENSE.md": "B licence",
    "/r/apps/web/public/font-licenses.txt": "font",
  };
  // path.join gives backslashes on Windows; the fake file system is keyed by POSIX paths.
  const px = (p) => p.replaceAll("\\", "/");
  const mk = (f) => ({
    existsSync: (p) => Object.keys(f).some((k) => k === px(p) || k.startsWith(px(p) + "/")),
    readdirSync: (p) =>
      Object.keys(f)
        .filter((k) => k.startsWith(px(p) + "/"))
        .map((k) => k.slice(px(p).length + 1)),
    readFileSync: (p) => f[px(p)],
  });
  const sep = (s) => s;
  it("collects texts", () => {
    const r = loadNotices(sep("/r"), lock, mk(files));
    expect(r.list).toEqual([
      { name: "a", version: "1.0.0", license: "MIT" },
      { name: "b", version: "2.0.0", license: "ISC" },
    ]);
    expect(r.text).toContain("B licence");
  });
  it("fails when a shipped package has no licence file", () => {
    const f = { ...files };
    delete f["/r/node_modules/b/LICENSE.md"];
    expect(() => loadNotices("/r", lock, mk(f))).toThrow(/b@2\.0\.0 \(no licence file\)/);
  });
  it("uses a checked-in licence text for a package that ships none, for that exact version only", () => {
    const f = { ...files };
    delete f["/r/node_modules/b/LICENSE.md"];
    f["/r/scripts/third-party-licences/b@2.0.0.txt"] = "B supplied licence";
    expect(loadNotices("/r", lock, mk(f)).text).toContain("B supplied licence");
    const g = { ...f };
    delete g["/r/scripts/third-party-licences/b@2.0.0.txt"];
    g["/r/scripts/third-party-licences/b@1.0.0.txt"] = "old";
    expect(() => loadNotices("/r", lock, mk(g))).toThrow(/b@2\.0\.0 \(no licence file\)/);
  });
});
