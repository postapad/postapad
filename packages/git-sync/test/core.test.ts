// Pure core: path mapping, blob ids, derived files, tree diff, push plan.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  GITIGNORE_LINES,
  MAX_COMMIT_FILE_BYTES,
  WARN_COMMIT_FILE_BYTES,
  blobMetaJson,
  buildPush,
  canonicalJson,
  chunkTreeChanges,
  classifyRepoPath,
  createGitHasher,
  diffTrees,
  gitSkippedJson,
  isNeverCommitted,
  noteIdOfPath,
  stableTrashMeta,
  trashMetaJson,
  utf8Bytes,
  vaultJson,
  webNotePath,
  type GitHasher,
  type LocalFile,
  type TreeChange,
} from "../src/index";

const hasher: GitHasher = createGitHasher(
  async (d) => new Uint8Array(createHash("sha1").update(d).digest()),
);
const ID = "01JG2K5M8N0P3Q6R9S1T4V7W0A";

async function file(path: string, text: string): Promise<LocalFile> {
  const b = utf8Bytes(text);
  return { path, sha: await hasher.blobSha(b), size: b.length, text };
}
function big(path: string, size: number, tag: string): LocalFile {
  return { path, sha: tag.padEnd(40, "0"), size };
}

describe("blob id", () => {
  it("matches git hash-object", async () => {
    expect(await hasher.blobSha(new Uint8Array())).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    expect(await hasher.blobSha(utf8Bytes("hello\n"))).toBe(
      "ce013625030ba8dba906f756967f9e9ca394464a",
    );
  });
});

describe("path mapping", () => {
  it("classifies by location", () => {
    const k = classifyRepoPath;
    expect(k("a/b.md")).toBe("note");
    expect(k("A.MD")).toBe("note");
    expect(k("attachments/x.md")).toBe("other");
    expect(k(".hidden/a.md")).toBe("other");
    expect(k("work/.a.md")).toBe("other");
    expect(k("notes.txt")).toBe("other");
    expect(k(".postapad/skills/proofread.md")).toBe("skill-file");
    expect(k(".postapad/skills/con.md")).toBe("other");
    expect(k(".postapad/skills/Upper.md")).toBe("other");
    expect(k(".postapad/skills/a/b.md")).toBe("other");
    expect(k(`attachments/${ID}/a.png`)).toBe("attachment");
    expect(k(`.postapad/trash/notes/${ID}/trash.json`)).toBe("trash-meta");
    expect(k(`.postapad/trash/notes/${ID}/Old.md`)).toBe("trash-note");
    expect(k(`.postapad/trash/attachments/${ID}/a.png`)).toBe("trash-attachment");
    expect(k(`.postapad/blobs/${ID}.json`)).toBe("blob-meta");
    expect(k(".postapad/vault.json")).toBe("vault-json");
    expect(k(".postapad/labels.json")).toBe("vault-file");
    expect(k(".postapad/other.json")).toBe("other");
    expect(k(".postapad/revisions/x")).toBe("ignored");
    expect(k(".postapad/lock")).toBe("ignored");
    expect(k(".gitignore")).toBe("gitignore");
    for (const l of GITIGNORE_LINES)
      expect(isNeverCommitted(l.endsWith("/") ? l + "x" : l)).toBe(true);
    expect(isNeverCommitted(".postapad/locks")).toBe(false);
  });
  it("extracts the note id", () => {
    expect(noteIdOfPath(`attachments/${ID}/a.png`)).toBe(ID);
    expect(noteIdOfPath(`.postapad/blobs/${ID}.json`)).toBe(ID);
    expect(noteIdOfPath(`.postapad/trash/notes/${ID}/trash.json`)).toBe(ID);
    expect(noteIdOfPath("a.md")).toBeNull();
  });
  it("computes web paths with core naming and collisions", () => {
    const src = { title: "Plan: A/B", id: ID };
    expect(webNotePath("work", src, "title", [])).toBe("work/Plan- A-B.md");
    expect(webNotePath("", { title: "X", id: ID }, "title", ["x.md"])).toBe("X (2).md");
    expect(webNotePath("", { title: "X", id: ID }, "title", ["x.md"], "x.md")).toBe("X.md");
    expect(webNotePath("g", { title: "X", id: ID }, "id", [])).toBe(`g/${ID}.md`);
  });
});

describe("derived files", () => {
  it("sorts keys by code point, compact", () => {
    expect(canonicalJson({ b: 1, a: [1, { z: null, y: true }], "𐀀": "x", "～": "y" })).toBe(
      '{"a":[1,{"y":true,"z":null}],"b":1,"～":"y","𐀀":"x"}',
    );
  });
  it("escapes like serde_json", () => {
    expect(canonicalJson('a"b\\c\n\t\u0001\u007f é')).toBe('"a\\"b\\\\c\\n\\t\\u0001\u007f é"');
    expect(() => canonicalJson("\uD800")).toThrow();
    expect(() => canonicalJson(1.5)).toThrow();
  });
  // Golden bytes: the strings the sidecar tests and scenario fixtures hold (crates/postapad-vault writes
  // `json!` objects through serde_json, whose maps are sorted).
  it("equals the sidecar byte form", () => {
    expect(trashMetaJson({ fileName: "Old idea.md", group: "", trashedAt: 1764900000000 })).toBe(
      '{"fileName":"Old idea.md","group":"","trashedAt":1764900000000,"v":1}',
    );
    expect(blobMetaJson(new Map([["list.png", { type: "image/png", trashedAt: null }]]))).toBe(
      '{"files":{"list.png":{"trashedAt":null,"type":"image/png"}},"v":1}',
    );
    expect(blobMetaJson(new Map())).toBeNull();
    expect(
      vaultJson({
        id: "01JFD3Q8ZK7W2N5V9XGMRT4B6C",
        fileNaming: "title",
        renameOnTitleChange: true,
      }),
    ).toBe(
      '{"fileNaming":"title","id":"01JFD3Q8ZK7W2N5V9XGMRT4B6C","postapadVault":1,"renameOnTitleChange":true}',
    );
    expect(gitSkippedJson(new Map([["attachments/x/v.mp4", 52428801]]))).toBe(
      '{"files":{"attachments/x/v.mp4":{"size":52428801}},"v":1}',
    );
  });
  it("matches every derived file of the scenario corpus", () => {
    const dir = fileURLToPath(new URL("../../../fixtures/git-sync/scenarios/", import.meta.url));
    const sc = JSON.parse(readFileSync(dir + "first-push-empty-repo.json", "utf8")) as {
      local: Record<string, { text?: string }>;
    };
    const t = sc.local[`.postapad/trash/notes/01JG2K5M8N0P3Q6R9S1T4V7W0C/trash.json`]!.text;
    expect(trashMetaJson(JSON.parse(t!) as Parameters<typeof trashMetaJson>[0])).toBe(t);
    const v = sc.local[".postapad/vault.json"]!.text!;
    expect(vaultJson(JSON.parse(v) as Parameters<typeof vaultJson>[0])).toBe(v);
    const b = sc.local[`.postapad/blobs/${ID}.json`]!.text!;
    expect(
      blobMetaJson(
        new Map(
          Object.entries(
            (JSON.parse(b) as { files: Record<string, { type: string; trashedAt: null }> })
              .files as Record<string, { type: string; trashedAt: null }>,
          ),
        ),
      ),
    ).toBe(b);
  });
  it("keeps the remote trash record unless the group differs", () => {
    const l = trashMetaJson({ fileName: "A (2).md", group: "g", trashedAt: 2 });
    const r = trashMetaJson({ fileName: "A.md", group: "g", trashedAt: 1 });
    expect(stableTrashMeta(l, r)).toBe(r);
    expect(stableTrashMeta(l, null)).toBe(l);
    expect(stableTrashMeta(l, trashMetaJson({ fileName: "A.md", group: "h", trashedAt: 1 }))).toBe(
      l,
    );
  });
});

describe("tree diff", () => {
  const f = (path: string, sha: string, mode = "100644" as const) => ({ path, sha, mode });
  it("reports added, modified, deleted in code unit order", () => {
    const d = diffTrees(
      [f("b", "1"), f("c", "2"), f("d", "3")],
      [f("a", "9"), f("b", "1"), f("c", "5"), f("～", "7")],
    );
    expect(d.map((e) => `${e.kind}:${e.path}`)).toEqual([
      "added:a",
      "modified:c",
      "deleted:d",
      "added:～",
    ]);
    expect(diffTrees([f("x", "1")], [f("x", "1", "100755" as never)]).length).toBe(1);
    expect(diffTrees([], [])).toEqual([]);
  });
});

describe("push plan", () => {
  const base = async (over: Partial<Parameters<typeof buildPush>[0]> = {}) => ({
    parent: "p",
    baseTree: "t",
    message: "2026-12-06T14:03:22+09:00",
    local: [] as LocalFile[],
    remote: new Map<string, string>(),
    remoteSkippedText: null,
    basePaths: new Set<string>(),
    firstPush: false,
    ownSkipped: new Set<string>(),
    hasher,
    ...over,
  });

  it("first push into an empty repo adds .gitignore and everything", async () => {
    const local = [
      await file("a.md", "A"),
      await file(".postapad/vault.json", "{}"),
      await file(".postapad/tmp/x", "t"),
    ];
    const r = await buildPush(await base({ parent: null, baseTree: null, firstPush: true, local }));
    expect(r.plan!.changes.map((c) => c.path)).toEqual([
      ".gitignore",
      ".postapad/vault.json",
      "a.md",
    ]);
    const gi = r.plan!.changes[0] as { text: string };
    expect(gi.text).toBe(GITIGNORE_LINES.join("\n") + "\n");
  });

  it("is null when nothing differs; never rewrites remote .gitignore or vault.json", async () => {
    const a = await file("a.md", "A");
    const v = await file(".postapad/vault.json", "{}");
    const r = await buildPush(
      await base({
        local: [a, v],
        remote: new Map([
          ["a.md", a.sha],
          [".gitignore", "x"],
          [".postapad/vault.json", "other"],
        ]),
        firstPush: true,
      }),
    );
    expect(r.plan).toBeNull();
  });

  it("deletes only managed paths that were in the base", async () => {
    const r = await buildPush(
      await base({
        local: [],
        remote: new Map([
          ["gone.md", "1"],
          ["new-remote.md", "2"],
          ["foreign.md", "3"],
          ["notes.txt", "4"],
          [".postapad/vault.json", "5"],
        ]),
        basePaths: new Set(["gone.md", "foreign.md", "notes.txt", ".postapad/vault.json"]),
        keep: new Set(["foreign.md"]),
      }),
    );
    expect(r.plan!.changes).toEqual([{ path: "gone.md", delete: true }]);
  });

  it("uploads binaries whose blob is not in the remote", async () => {
    const img = { path: `attachments/${ID}/a.png`, sha: "a".repeat(40), size: 10 };
    const r = await buildPush(await base({ local: [img] }));
    expect(r.plan!.changes).toEqual([{ path: img.path, mode: "100644", sha: img.sha }]);
    expect(r.uploads).toEqual([{ path: img.path, sha: img.sha }]);
    const r2 = await buildPush(
      await base({ local: [img], remote: new Map([["elsewhere.bin", img.sha]]) }),
    );
    expect(r2.uploads).toEqual([]);
  });

  it("leaves out files over 50 MiB, warns over 25 MiB, records git-skipped", async () => {
    const clip = big(`attachments/${ID}/clip.mp4`, WARN_COMMIT_FILE_BYTES + 1, "c");
    const video = big(`attachments/${ID}/video.mp4`, MAX_COMMIT_FILE_BYTES + 1, "d");
    const exact = big(`attachments/${ID}/exact.bin`, MAX_COMMIT_FILE_BYTES, "e");
    const meta = await file(
      `.postapad/blobs/${ID}.json`,
      '{"files":{"clip.mp4":{"trashedAt":null,"type":"video/mp4"},"exact.bin":{"trashedAt":null,"type":""},"video.mp4":{"trashedAt":null,"type":"video/mp4"}},"v":1}',
    );
    const r = await buildPush(await base({ local: [clip, video, exact, meta] }));
    const paths = r.plan!.changes.map((c) => c.path);
    expect(paths).toEqual([
      ".postapad/blobs/" + ID + ".json",
      ".postapad/git-skipped.json",
      clip.path,
      exact.path,
    ]);
    const m = r.plan!.changes[0] as { text: string };
    expect(m.text).toBe(
      '{"files":{"clip.mp4":{"trashedAt":null,"type":"video/mp4"},"exact.bin":{"trashedAt":null,"type":""}},"v":1}',
    );
    const s = r.plan!.changes[1] as { text: string };
    expect(s.text).toBe(`{"files":{"${video.path}":{"size":${video.size}}},"v":1}`);
    expect(r.plan!.skipped).toEqual([{ path: video.path, size: video.size, reason: "too-large" }]);
    expect(r.warnings.map((w) => w.path)).toEqual([clip.path, exact.path]);
    expect([...r.ownSkipped]).toEqual([video.path]);
  });

  it("drops the blob metadata file when every entry is skipped", async () => {
    const video = big(`attachments/${ID}/video.mp4`, MAX_COMMIT_FILE_BYTES + 1, "d");
    const meta = await file(
      `.postapad/blobs/${ID}.json`,
      '{"files":{"video.mp4":{"trashedAt":null,"type":""}},"v":1}',
    );
    const r = await buildPush(await base({ local: [video, meta] }));
    expect(r.plan!.changes.map((c) => c.path)).toEqual([".postapad/git-skipped.json"]);
  });

  it("keeps other devices' skipped entries, replaces and clears its own", async () => {
    const remoteText =
      '{"files":{"mine.bin":{"size":60000000},"theirs.bin":{"size":70000000}},"v":1}';
    const sha = (await file("x", remoteText)).sha;
    const common = {
      remote: new Map([[".postapad/git-skipped.json", sha]]),
      remoteSkippedText: remoteText,
      basePaths: new Set([".postapad/git-skipped.json"]),
      ownSkipped: new Set(["mine.bin"]),
    };
    const r = await buildPush(await base({ local: [], ...common }));
    expect((r.plan!.changes[0] as { text: string }).text).toBe(
      '{"files":{"theirs.bin":{"size":70000000}},"v":1}',
    );
    const only = '{"files":{"mine.bin":{"size":60000000}},"v":1}';
    const r2 = await buildPush(
      await base({
        local: [],
        ...common,
        remoteSkippedText: only,
        remote: new Map([[".postapad/git-skipped.json", (await file("x", only)).sha]]),
      }),
    );
    expect(r2.plan!.changes).toEqual([{ path: ".postapad/git-skipped.json", delete: true }]);
  });

  it("chunks by files and inline bytes", () => {
    const t = (n: number, size = 1): TreeChange => ({
      path: `f${n}`,
      mode: "100644",
      text: "x".repeat(size),
    });
    expect(chunkTreeChanges([t(1), t(2), t(3), t(4), t(5)], 2).map((c) => c.length)).toEqual([
      2, 2, 1,
    ]);
    expect(
      chunkTreeChanges([t(1, 6), t(2, 6), t(3, 20), t(4, 1)], 500, 10).map((c) => c.length),
    ).toEqual([1, 1, 1, 1]);
    expect(chunkTreeChanges([t(1, 4), t(2, 4), t(3, 4)], 500, 10).map((c) => c.length)).toEqual([
      2, 1,
    ]);
    const bin: TreeChange = { path: "b", mode: "100644", sha: "a" };
    expect(chunkTreeChanges([bin, bin, bin], 500, 1).length).toBe(1);
    expect(chunkTreeChanges([])).toEqual([]);
    expect(
      chunkTreeChanges(Array.from({ length: 501 }, (_, i) => t(i))).map((c) => c.length),
    ).toEqual([500, 1]);
  });
});
