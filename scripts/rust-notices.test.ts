import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs module without types
import { renderNotices, shippedCrates, treeCrates } from "./rust-notices.mjs";

const pkg = (name: string, extra: object = {}) => ({
  id: name,
  name,
  version: "1.0.0",
  license: "MIT",
  manifest_path: `/x/${name}/Cargo.toml`,
  ...extra,
});

describe("rust notices", () => {
  it("lists normal dependencies only and leaves out workspace members, dev and build crates", () => {
    const metadata = {
      workspace_members: ["cli", "lib"],
      packages: ["cli", "lib", "dep", "deep", "devonly", "buildonly"].map((n) => pkg(n)),
      resolve: {
        nodes: [
          {
            id: "cli",
            deps: [
              { pkg: "lib", dep_kinds: [{ kind: null }] },
              { pkg: "devonly", dep_kinds: [{ kind: "dev" }] },
              { pkg: "buildonly", dep_kinds: [{ kind: "build" }] },
            ],
          },
          { id: "lib", deps: [{ pkg: "dep", dep_kinds: [{ kind: null }] }] },
          { id: "dep", deps: [{ pkg: "deep", dep_kinds: [{ kind: "build" }, { kind: null }] }] },
        ],
      },
    };
    expect(shippedCrates(metadata, "cli").map((c: { name: string }) => c.name)).toEqual([
      "deep",
      "dep",
    ]);
  });

  it("renders every crate with its licence and text", () => {
    const text = renderNotices([
      {
        name: "renamore",
        version: "0.3.2",
        license: "MIT OR Apache-2.0",
        repository: "",
        texts: [{ file: "LICENSE-MIT", text: "Copyright (c) 2022 Indiana Kernick\n" }],
      },
      { name: "bare", version: "1.0.0", license: "MIT", repository: "", texts: [] },
    ]);
    expect(text).toContain("renamore 0.3.2");
    expect(text).toContain("Copyright (c) 2022 Indiana Kernick");
    expect(text).toContain("bare 1.0.0");
  });

  it("reads cargo tree lines", () => {
    expect([...treeCrates("serde v1.0.1\nsyn v3.0.0 (proc-macro)\n")]).toEqual([
      "serde 1.0.1",
      "syn 3.0.0",
    ]);
  });

  it("the notices cover every crate of the shipped binary", () => {
    const cargo = spawnSync("cargo", ["--version"]);
    if (cargo.status !== 0) return; // no Rust toolchain here; CI's desktop job runs the check
    const r = spawnSync(process.execPath, ["scripts/rust-notices.mjs", "--check"], {
      encoding: "utf8",
    });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  }, 120_000);
});
