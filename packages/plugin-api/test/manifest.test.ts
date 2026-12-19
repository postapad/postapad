import { describe, expect, it } from "vitest";
import { webcrypto } from "node:crypto";
import {
  checkBundleFiles,
  checkInstallIdentity,
  fileHash,
  LIMITS,
  namespacedId,
  parseManifest,
  validateManifest,
  verifyBundle,
  type PluginManifest,
} from "../src/index";
import { HASH, validManifest } from "./helpers";

function errors(value: unknown): string[] {
  const r = validateManifest(value);
  return r.ok ? [] : r.errors.map((e) => e.path);
}

describe("validateManifest", () => {
  it("accepts the reference manifest and fills in defaults", () => {
    const r = validateManifest(validManifest({ contributes: undefined, net: undefined }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.warnings).toEqual([]);
    expect(r.manifest.net).toEqual([]);
    expect(r.manifest.contributes).toEqual({
      views: [],
      commands: [],
      importers: [],
      exporters: [],
      slots: [],
      skills: [],
    });
  });

  it("rejects a non-object", () => {
    expect(errors(null)).toEqual([""]);
    expect(errors([])).toEqual([""]);
  });

  it.each([
    "ab",
    "Kanban",
    "1abc",
    "-abc",
    "has_underscore",
    "has.dot",
    "a".repeat(41),
    "",
    42,
    undefined,
  ])("rejects bad id %j", (id) => {
    expect(errors(validManifest({ id }))).toContain("id");
  });

  it.each(["abc", "a-b", "kanban", "a".repeat(40), "x9-"])("accepts id %j", (id) => {
    expect(errors(validManifest({ id }))).toEqual([]);
  });

  it("warns about unknown keys at every level but still accepts", () => {
    const m = validManifest({ homepage: "https://example.org" });
    (m.contributes as Record<string, unknown>).panels = [];
    (m.contributes as { views: Record<string, unknown>[] }).views[0]!.badge = "assets/icon.svg";
    const r = validateManifest(m);
    expect(r.ok).toBe(true);
    expect(r.warnings.map((w) => w.path)).toEqual([
      "homepage",
      "contributes.panels",
      "contributes.views[0].badge",
    ]);
    if (r.ok) expect("homepage" in r.manifest).toBe(false);
  });

  it("needs manifestVersion 1, semver, major.minor api", () => {
    expect(errors(validManifest({ manifestVersion: 2 }))).toContain("manifestVersion");
    expect(errors(validManifest({ version: "1.0" }))).toContain("version");
    expect(errors(validManifest({ version: "1.0.0-beta.1" }))).toEqual([]);
    expect(errors(validManifest({ api: "1" }))).toContain("api");
    expect(errors(validManifest({ api: "01.0" }))).toContain("api");
    expect(errors(validManifest({ api: 1.0 }))).toContain("api");
  });

  it("needs localized strings with en", () => {
    expect(errors(validManifest({ name: { ko: "칸반" } }))).toContain("name");
    expect(errors(validManifest({ name: "Kanban" }))).toContain("name");
    expect(errors(validManifest({ name: { en: "" } }))).toContain("name.en");
    expect(errors(validManifest({ name: { en: "a\nb" } }))).toContain("name.en");
    expect(errors(validManifest({ name: { en: "x", "not a tag": "y" } }))).toContain(
      "name.not a tag",
    );
    expect(errors(validManifest({ name: { en: "x".repeat(61) } }))).toContain("name.en");
  });

  it("checks permissions and net origins", () => {
    expect(errors(validManifest({ permissions: ["notes.write"] }))).toContain("permissions[0]");
    expect(errors(validManifest({ permissions: ["storage", "storage"] }))).toContain(
      "permissions[1]",
    );
    expect(errors(validManifest({ net: ["https://a.example"] }))).toContain("net");
    expect(errors(validManifest({ permissions: ["net"] }))).toContain("permissions");
    const ok = validManifest({
      permissions: ["net"],
      net: ["https://a.example", "http://localhost:11434"],
    });
    expect(errors(ok)).toEqual([]);
    for (const bad of [
      "http://a.example",
      "https://a.example/path",
      "https://*.example",
      "https://A.example",
      "https://user@a.example",
      "https://a.example:99999",
      "https://example",
      "ftp://a.example",
    ]) {
      expect(errors(validManifest({ permissions: ["net"], net: [bad] }))).toContain("net[0]");
    }
    const many = Array.from({ length: LIMITS.netOrigins + 1 }, (_, i) => `https://a${i}.example`);
    expect(errors(validManifest({ permissions: ["net"], net: many }))).toContain("net");
  });

  it("checks files: paths, hashes, caps, main", () => {
    const withFiles = (files: unknown) => errors(validManifest({ files }));
    expect(withFiles({ "main.js": "sha256-abc" })).toContain("files.main.js");
    expect(withFiles({ "main.js": HASH, "../x.js": HASH })).toContain("files.../x.js");
    expect(withFiles({ "main.js": HASH, "/abs.js": HASH })).toContain("files./abs.js");
    expect(withFiles({ "main.js": HASH, "a\\b.js": HASH })).toContain("files.a\\b.js");
    expect(withFiles({ "main.js": HASH, "a//b.js": HASH })).toContain("files.a//b.js");
    expect(withFiles({ "main.js": HASH, "manifest.json": HASH })).toContain("files.manifest.json");
    expect(withFiles({ "main.js": HASH, "Main.js": HASH })).toContain("files.Main.js");
    expect(withFiles({ "lib.js": HASH })).toContain("main");
    expect(withFiles({})).toContain("files");
    const many: Record<string, string> = { "main.js": HASH };
    for (let i = 0; i < LIMITS.files; i++) many[`f${i}.js`] = HASH;
    expect(withFiles(many)).toContain("files");
    expect(
      withFiles({ "main.js": HASH, [`${"a".repeat(LIMITS.pathLength)}.js`]: HASH }).length,
    ).toBe(1);
  });

  it("checks contributions", () => {
    const contrib = (c: Record<string, unknown>) =>
      errors(validManifest({ contributes: c, permissions: ["storage"] }));
    expect(contrib({ views: [{ id: "a", title: { en: "A" }, placement: [] }] })).toContain(
      "contributes.views[0].placement",
    );
    expect(contrib({ views: [{ id: "a", title: { en: "A" }, placement: ["float"] }] })).toContain(
      "contributes.views[0].placement",
    );
    expect(
      contrib({
        commands: [
          { id: "a", title: { en: "A" } },
          { id: "a", title: { en: "B" } },
        ],
      }),
    ).toContain("contributes.commands[1].id");
    expect(contrib({ commands: [{ id: "a b", title: { en: "A" } }] })).toContain(
      "contributes.commands[0].id",
    );
    expect(contrib({ commands: [{ id: "a", title: { en: "A" }, menu: "tools" }] })).toContain(
      "contributes.commands[0].menu",
    );
    expect(contrib({ slots: [{ id: "s", slot: "toolbar", title: { en: "S" } }] })).toContain(
      "contributes.slots[0].slot",
    );
    expect(contrib({ skills: [{ id: "k", title: { en: "K" }, file: "skills/k.md" }] })).toContain(
      "contributes.skills[0].file",
    );
    expect(
      contrib({ importers: [{ id: "i", title: { en: "I" }, extensions: [".enex"] }] }),
    ).toContain("contributes.importers");
    expect(contrib({ exporters: [{ id: "e", title: { en: "E" }, extension: "enex" }] })).toContain(
      "contributes.exporters[0].extension",
    );
    const tooMany = Array.from({ length: LIMITS.contributionsPerKind + 1 }, (_, i) => ({
      id: `c${i}`,
      title: { en: "C" },
    }));
    expect(contrib({ commands: tooMany })).toContain("contributes.commands");
    const ok = validManifest({
      permissions: ["notes.create", "notes.read.text"],
      files: { "main.js": HASH, "skills/k.md": HASH },
      contributes: {
        importers: [{ id: "i", title: { en: "I" }, extensions: [".enex", ".xml"] }],
        exporters: [{ id: "e", title: { en: "E" }, extension: ".enex" }],
        slots: [{ id: "s", slot: "sidebar.bottom", title: { en: "S" } }],
        skills: [{ id: "k", title: { en: "K" }, file: "skills/k.md" }],
      },
    });
    expect(errors(ok)).toEqual([]);
  });
});

describe("exporters", () => {
  const exporter = { id: "e", title: { en: "E" }, extension: ".txt" };
  it("need the notes.read.text permission, because they are handed note text", () => {
    expect(errors(validManifest({ contributes: { exporters: [exporter] } }))).toContain(
      "contributes.exporters",
    );
    expect(
      errors(
        validManifest({ permissions: ["notes.read.text"], contributes: { exporters: [exporter] } }),
      ),
    ).toEqual([]);
  });
});

describe("parseManifest", () => {
  it("parses bytes and text", () => {
    const text = JSON.stringify(validManifest());
    expect(parseManifest(text).ok).toBe(true);
    expect(parseManifest(new TextEncoder().encode(text)).ok).toBe(true);
  });

  it("enforces the 64 KiB cap before parsing", () => {
    const big = JSON.stringify(validManifest({ pad: "x".repeat(LIMITS.manifestBytes) }));
    const r = parseManifest(big);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]!.message).toMatch(/larger/);
    // Multi-byte characters count as bytes, not characters.
    const ko = JSON.stringify(validManifest({ pad: "가".repeat(22_000) }));
    expect(ko.length).toBeLessThan(LIMITS.manifestBytes);
    expect(parseManifest(ko).ok).toBe(false);
  });

  it("rejects invalid UTF-8, a BOM and invalid JSON", () => {
    expect(parseManifest(new Uint8Array([0x7b, 0xff, 0x7d])).ok).toBe(false);
    expect(parseManifest("﻿" + JSON.stringify(validManifest())).ok).toBe(false);
    expect(parseManifest("{").ok).toBe(false);
  });
});

describe("bundle checks", () => {
  const digest = async (b: Uint8Array) =>
    new Uint8Array(await webcrypto.subtle.digest("SHA-256", b));

  async function manifestFor(files: Map<string, Uint8Array>): Promise<PluginManifest> {
    const hashes: Record<string, string> = {};
    for (const [p, b] of files) hashes[p] = await fileHash(b, digest);
    const r = validateManifest(validManifest({ files: hashes }));
    if (!r.ok) throw new Error("bad test manifest");
    return r.manifest;
  }

  it("hashes like SRI and verifies every file", async () => {
    expect(await fileHash(new Uint8Array(), digest)).toBe(
      "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
    );
    const files = new Map([
      ["main.js", new TextEncoder().encode("export {}")],
      ["assets/icon.svg", new TextEncoder().encode("<svg/>")],
    ]);
    const m = await manifestFor(files);
    expect(await verifyBundle(m, files, digest)).toEqual([]);
    // Default digest is WebCrypto (Node 20+ has it on globalThis).
    expect(await verifyBundle(m, files)).toEqual([]);
    const tampered = new Map(files).set("main.js", new TextEncoder().encode("export {};"));
    expect(await verifyBundle(m, tampered, digest)).toEqual([
      { path: "main.js", message: "hash does not match `files`" },
    ]);
  });

  it("flags missing, extra and oversized files", async () => {
    const files = new Map([
      ["main.js", new Uint8Array(1)],
      ["assets/icon.svg", new Uint8Array(1)],
    ]);
    const m = await manifestFor(files);
    const sizes = new Map([
      ["main.js", LIMITS.bundleBytes],
      ["extra.js", 1],
      ["manifest.json", 1],
      ["LICENSE", 1],
      ["signature", 1],
    ]);
    expect(checkBundleFiles(m, sizes).map((i) => i.path)).toEqual(["assets/icon.svg", "extra.js"]);
    sizes.set("assets/icon.svg", 1);
    sizes.delete("extra.js");
    expect(checkBundleFiles(m, sizes)).toEqual([
      { path: "", message: `files total more than ${LIMITS.bundleBytes} bytes` },
    ]);
  });
});

describe("skill contributions", () => {
  const withSkills = (skills: unknown[]) =>
    validManifest({
      files: { "main.js": HASH, "skills/a.md": HASH, "skills/b.md": HASH, "skills/c.txt": HASH },
      contributes: { skills },
    });

  it("accepts two skills with different files and localized titles", () => {
    const m = withSkills([
      { id: "a", title: { en: "A", ko: "에이" }, file: "skills/a.md" },
      { id: "b", title: { en: "B" }, file: "skills/b.md" },
    ]);
    expect(errors(m)).toEqual([]);
  });

  it("rejects a missing title, a non-md file, a shared file and unknown keys as a warning", () => {
    expect(errors(withSkills([{ id: "a", file: "skills/a.md" }]))).toContain(
      "contributes.skills[0].title",
    );
    expect(errors(withSkills([{ id: "a", title: { en: "A" }, file: "skills/c.txt" }]))).toContain(
      "contributes.skills[0].file",
    );
    expect(
      errors(
        withSkills([
          { id: "a", title: { en: "A" }, file: "skills/a.md" },
          { id: "b", title: { en: "B" }, file: "skills/a.md" },
        ]),
      ),
    ).toContain("contributes.skills[1].file");
    const r = validateManifest(
      withSkills([{ id: "a", title: { en: "A" }, file: "skills/a.md", run: "x" }]),
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.warnings.map((w) => w.path)).toContain("contributes.skills[0].run");
  });

  it("reports a skill file over the size cap in the bundle check", () => {
    const r = validateManifest(withSkills([{ id: "a", title: { en: "A" }, file: "skills/a.md" }]));
    if (!r.ok) throw new Error("bad test manifest");
    const files = (skill: number) =>
      new Map([
        ["main.js", 1],
        ["skills/a.md", skill],
        ["skills/b.md", 1],
        ["skills/c.txt", 1],
      ]);
    expect(checkBundleFiles(r.manifest, files(LIMITS.skillBytes + 1)).map((i) => i.path)).toEqual([
      "skills/a.md",
    ]);
    expect(checkBundleFiles(r.manifest, files(LIMITS.skillBytes))).toEqual([]);
  });
});

describe("identity", () => {
  it("namespaces contributions", () => {
    expect(namespacedId("kanban", "board")).toBe("plugin.kanban.board");
  });

  it("reserves first-party ids for the Postapad signature and pins the signer", () => {
    expect(
      checkInstallIdentity({ id: "kanban", signerKey: null, signedByPostapad: false }),
    ).toEqual({
      ok: false,
      reason: "reserved-id",
    });
    expect(checkInstallIdentity({ id: "kanban", signerKey: "pp", signedByPostapad: true })).toEqual(
      {
        ok: true,
        replace: false,
      },
    );
    expect(
      checkInstallIdentity({
        id: "my-board",
        signerKey: "k2",
        signedByPostapad: false,
        installed: { signerKey: "k1" },
      }),
    ).toEqual({ ok: false, reason: "different-signer" });
    expect(
      checkInstallIdentity({
        id: "my-board",
        signerKey: null,
        signedByPostapad: false,
        installed: { signerKey: null },
      }),
    ).toEqual({ ok: true, replace: true });
  });
});
