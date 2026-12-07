// Every fixture scenario (fixtures/git-sync/scenarios) through the engine, a MemoryBackend and the fake GitHub.
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MemoryBackend, type StorageBackend } from "@postapad/core";
import { base64ToBytes, bytesToBase64, parseBlobMeta } from "../src/index";
import { FakeGitHub } from "./support/fake-github";
import { makeDevice } from "./support/device";

const dir = fileURLToPath(new URL("../../../fixtures/git-sync/scenarios/", import.meta.url));
const dec = new TextDecoder();
const enc = new TextEncoder();

interface Entry {
  text?: string;
  base64?: string;
  synthetic?: { size: number; byte: number };
}
type Tree = Record<string, Entry>;
interface Scenario {
  id: string;
  env: { now: string; newIds: string[]; deviceLabel: string; fileNaming: string };
  base: Tree | null;
  local: Tree;
  remote: Tree | null;
  expected: {
    local: Tree;
    remote: Tree;
    commit: { message: string } | null;
    report: Record<string, unknown>[];
  };
}

function bytesOf(e: Entry): Uint8Array {
  if (e.text !== undefined) return enc.encode(e.text);
  if (e.base64 !== undefined) return base64ToBytes(e.base64)!;
  return new Uint8Array(e.synthetic!.size).fill(e.synthetic!.byte);
}

function seedTree(tree: Tree): Record<string, Uint8Array> {
  return Object.fromEntries(Object.entries(tree).map(([p, e]) => [p, bytesOf(e)]));
}

/** Builds a vault from a tree in committed form. */
async function fillStorage(
  storage: MemoryBackend,
  tree: Tree,
  nowRef: { v: number },
): Promise<void> {
  const trashMeta = (id: string): { group: string; trashedAt: number } | null => {
    const e = tree[`.postapad/trash/notes/${id}/trash.json`];
    return e?.text ? (JSON.parse(e.text) as { group: string; trashedAt: number }) : null;
  };
  const trashed: [string, number][] = [];
  for (const [path, e] of Object.entries(tree)) {
    if (e.text === undefined) continue;
    const m = /^\.postapad\/trash\/notes\/([^/]+)\/(.+\.md)$/.exec(path);
    if (m) {
      const meta = trashMeta(m[1]!)!;
      const s = await storage.create(e.text, { group: meta.group });
      trashed.push([s.id, meta.trashedAt]);
    } else if (
      path.endsWith(".md") &&
      !path.startsWith(".postapad/") &&
      !path.startsWith("attachments/")
    ) {
      const i = path.lastIndexOf("/");
      const group = i < 0 ? "" : path.slice(0, i);
      try {
        await storage.create(e.text, { group });
      } catch {
        // A note whose frontmatter no longer parses: create it with a valid one, then write the text.
        const id = /^id: ([A-Z0-9]+)/m.exec(e.text)![1]!;
        const s = await storage.create(
          `---
id: ${id}
---
`,
          { group },
        );
        await storage.write(s.id, e.text, { expectedRev: s.rev });
      }
    }
  }
  for (const [path, e] of Object.entries(tree)) {
    const m = /^(?:\.postapad\/trash\/)?attachments\/([^/]+)\/(.+)$/.exec(path);
    if (!m) continue;
    const metaText = tree[`.postapad/blobs/${m[1]}.json`]?.text;
    const type = metaText ? (parseBlobMeta(metaText).get(m[2]!)?.type ?? "") : "";
    await storage.putBlob(m[1]!, m[2]!, bytesOf(e), type === "" ? {} : { type });
    if (path.startsWith(".postapad/")) await storage.trashBlob(m[1]!, m[2]!);
  }
  const labels = tree[".postapad/labels.json"]?.text;
  if (labels !== undefined)
    await storage.writeVaultFile("labels.json", labels, { expectedRev: null });
  for (const [path, e] of Object.entries(tree)) {
    const m = /^\.postapad\/(skills\/[^/]+\.md)$/.exec(path);
    if (m && e.text !== undefined) {
      await storage.writeVaultFile(m[1] as `skills/${string}.md`, e.text, { expectedRev: null });
    }
  }
  for (const [id, at] of trashed) {
    nowRef.v = at;
    await storage.trash(id);
  }
}

/** The local vault as a comparable set of lines, independent of file names. */
async function describeLocal(storage: StorageBackend): Promise<string[]> {
  const out: string[] = [];
  for (const where of ["notes", "trash"] as const) {
    for (const s of await storage.list({ in: where })) {
      const rec = await storage.read(s.id);
      out.push(`${where === "trash" ? "trash" : "live"}|${s.group}|${rec.text}`);
      for (const b of await storage.listBlobs(s.id, { includeTrashed: true })) {
        const bytes = await storage.getBlob(s.id, b.name);
        out.push(
          `att|${s.id}|${b.name}|${b.trashedAt === null ? "live" : "trash"}|${b.type}|${bytes.length}|${bytesToBase64(bytes.slice(0, 64))}`,
        );
      }
    }
  }
  try {
    out.push(`labels|${(await storage.readVaultFile("labels.json")).text}`);
  } catch {
    // none
  }
  for (const f of await storage.listVaultFiles("skills")) out.push(`skill|${f.name}|${f.text}`);
  return out.sort();
}

function describeTree(tree: Tree): string[] {
  const out: string[] = [];
  for (const [path, e] of Object.entries(tree)) {
    let m: RegExpExecArray | null;
    if ((m = /^\.postapad\/trash\/notes\/([^/]+)\/.+\.md$/.exec(path))) {
      const meta = JSON.parse(tree[`.postapad/trash/notes/${m[1]}/trash.json`]!.text!) as {
        group: string;
      };
      out.push(`trash|${meta.group}|${e.text}`);
    } else if (
      path.endsWith(".md") &&
      !path.startsWith(".postapad/") &&
      !path.startsWith("attachments/")
    ) {
      const i = path.lastIndexOf("/");
      out.push(`live|${i < 0 ? "" : path.slice(0, i)}|${e.text}`);
    } else if ((m = /^(\.postapad\/trash\/)?attachments\/([^/]+)\/(.+)$/.exec(path))) {
      const bytes = bytesOf(e);
      const meta = tree[`.postapad/blobs/${m[2]}.json`]?.text;
      const type = meta ? (parseBlobMeta(meta).get(m[3]!)?.type ?? "") : "";
      out.push(
        `att|${m[2]}|${m[3]}|${m[1] ? "trash" : "live"}|${type}|${bytes.length}|${bytesToBase64(bytes.slice(0, 64))}`,
      );
    } else if (path === ".postapad/labels.json") out.push(`labels|${e.text}`);
    else if ((m = /^\.postapad\/(skills\/[^/]+\.md)$/.exec(path)))
      out.push(`skill|${m[1]}|${e.text}`);
  }
  return out.sort();
}

describe("fixture scenarios through the engine", () => {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  it("has all 34 scenarios", () => expect(files).toHaveLength(34));
  for (const file of files) {
    const sc = JSON.parse(readFileSync(dir + file, "utf8")) as Scenario;
    it(
      sc.id,
      async () => {
        const fake = new FakeGitHub();
        let baseRef: { commit: string; tree: string } | null = null;
        const probe = makeDevice({ fake });
        if (sc.base !== null) {
          const commit = fake.seed(seedTree(sc.base));
          baseRef = { commit, tree: (await probe.transport.getCommit(commit)).tree };
        }
        if (sc.remote !== null) fake.seed(seedTree(sc.remote));
        const headBefore = fake.head();
        const nowRef = { v: 1_000 };
        const storage = new MemoryBackend({ now: () => nowRef.v++ });
        await fillStorage(storage, sc.local, nowRef);
        const vaultId = sc.local[".postapad/vault.json"]?.text
          ? (JSON.parse(sc.local[".postapad/vault.json"].text) as { id: string }).id
          : "VAULT";
        const dev = makeDevice({
          fake,
          storage,
          vaultId,
          base: baseRef,
          iso: sc.env.now,
          newIds: sc.env.newIds,
          label: sc.env.deviceLabel,
        });
        const report = await dev.engine.sync();
        expect(report.error, JSON.stringify(report.error)).toBeUndefined();
        expect(report.items).toEqual(sc.expected.report);

        const after = fake.files();
        const expRemote = Object.keys(sc.expected.remote);
        expect(Object.keys(after).sort()).toEqual(expRemote.sort());
        for (const [p, e] of Object.entries(sc.expected.remote)) {
          if (e.synthetic) expect(after[p]!.length, p).toBe(e.synthetic.size);
          else expect(after[p], p).toBe(dec.decode(bytesOf(e)));
        }
        if (sc.expected.commit === null) expect(fake.head()).toBe(headBefore);
        else {
          expect(fake.head()).not.toBe(headBefore);
          expect((await dev.transport.getCommit(fake.head()!)).message).toBe(
            sc.expected.commit.message,
          );
        }
        expect(await describeLocal(storage)).toEqual(describeTree(sc.expected.local));

        const again = await dev.engine.sync();
        expect(again.outcome, JSON.stringify(again)).toBe("up-to-date");
        expect(again.pushed).toBeNull();
      },
      120_000,
    );
  }
});
