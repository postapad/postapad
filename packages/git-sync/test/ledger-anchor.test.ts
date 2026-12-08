import { describe, expect, it } from "vitest";
import { parseReceipt } from "@postapad/core";
import {
  isLedgerHeadPath,
  ledgerHeadPath,
  ledgerHeadText,
  parseLedgerHeadFile,
  readGitLedgerAnchors,
  type RepoTransport,
} from "../src";

const ID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const H1 = "a".repeat(64);
const H2 = "b".repeat(64);

describe("ledger head file", () => {
  it("round-trips and rejects other spellings", () => {
    const path = ledgerHeadPath(ID);
    expect(isLedgerHeadPath(path)).toBe(true);
    expect(isLedgerHeadPath(".postapad/ledger/x.head")).toBe(false);
    const text = ledgerHeadText({ seq: 7, entryHash: H1 });
    expect(text).toBe(`7 ${H1}\n`);
    expect(parseLedgerHeadFile(path, text)).toEqual({
      ledgerId: ID,
      head: { seq: 7, entryHash: H1 },
    });
    expect(parseLedgerHeadFile(path, `07 ${H1}\n`)).toBeNull();
    expect(parseLedgerHeadFile(path, `7 ${H1}`)).toBeNull();
    expect(parseLedgerHeadFile(path, `7 ${H1.toUpperCase()}\n`)).toBeNull();
  });
});

describe("readGitLedgerAnchors", () => {
  it("reads the heads of the commits that changed the head file, oldest first", async () => {
    const path = ledgerHeadPath(ID);
    const blobs: Record<string, string> = {
      b1: `1 ${H1}\n`,
      b2: `2 ${H2}\n`,
      junk: "nope\n",
    };
    const commits = [
      { sha: "c3", tree: "t3", parents: [], message: "", authorDate: "2026-03-01T00:00:00Z" },
      { sha: "c2", tree: "t2", parents: [], message: "", authorDate: "2026-02-01T00:00:00Z" },
      { sha: "c1", tree: "t1", parents: [], message: "", authorDate: "2026-01-01T00:00:00Z" },
    ];
    const treeBlob: Record<string, string> = { t3: "b2", t2: "junk", t1: "b1" };
    const t = {
      getHead: () => Promise.resolve("c3"),
      getCommit: (s: string) => Promise.resolve(commits.find((c) => c.sha === s)!),
      getTree: (s: string) =>
        Promise.resolve({
          sha: s,
          entries: [{ path, mode: "100644", type: "blob", sha: treeBlob[s]! }],
        }),
      getBlob: (s: string) => Promise.resolve(new TextEncoder().encode(blobs[s])),
      listPathHistory: () => Promise.resolve({ commits, next: null }),
    } as unknown as RepoTransport;
    const out = await readGitLedgerAnchors(t, "main");
    expect(out.map((l) => parseReceipt(l))).toEqual([
      { ledgerId: ID, seq: 1, entryHash: H1 },
      { ledgerId: ID, seq: 2, entryHash: H2 },
    ]);
    expect(out[0]).toContain("2026-01-01T00:00:00.000Z");
  });
});
