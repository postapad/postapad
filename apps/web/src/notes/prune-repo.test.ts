import { createNoteText } from "@postapad/core";
import type { SyncState, SyncStateStore } from "@postapad/git-sync";
import { describe, expect, it } from "vitest";
import { FakeGitHub } from "../../../../packages/git-sync/test/support/fake-github";
import { makeDevice } from "../../../../packages/git-sync/test/support/device";
import { repoHistoryOf, type RepoAccess } from "./prune-repo";

const ID = "01JH0000000000000000000001";
const CREATED = "2026-12-12T10:00:00+09:00";
const note = (body: string): string =>
  createNoteText({ id: ID as never, created: CREATED, updated: CREATED }, body);

function access(
  files: Record<string, string>[],
  opts: { connected?: boolean; indexed?: boolean } = {},
): RepoAccess & { requests: number } {
  const fake = new FakeGitHub({ owner: "o", name: "r" });
  const dev = makeDevice({ fake });
  for (const f of files) fake.seed(f);
  const out = {
    requests: 0,
    vaultId: "v",
    state: {
      load: async () =>
        opts.connected === false
          ? null
          : ({ base: { commit: "c" }, repo: { branch: "main" } } as unknown as SyncState),
      loadBaseIndex: async () => ({
        entries: opts.indexed === false ? [] : [{ noteId: ID, path: "n.md" }],
      }),
    } as unknown as SyncStateStore,
    transport: async () => {
      out.requests++;
      return dev.transport;
    },
  };
  return out;
}

describe("repoHistoryOf", () => {
  it("is none when git backup is not connected, with no request", async () => {
    const a = access([], { connected: false });
    expect(await repoHistoryOf(a, ID)).toBe("none");
    expect(a.requests).toBe(0);
  });

  it("is none for a note that was never synced, with no request", async () => {
    const a = access([{ "n.md": note("x") }], { indexed: false });
    expect(await repoHistoryOf(a, ID)).toBe("none");
    expect(a.requests).toBe(0);
  });

  it("is content when an older commit had text the file no longer has", async () => {
    const a = access([{ "n.md": note("hello\n") }, { "n.md": note("") }]);
    expect(await repoHistoryOf(a, ID)).toBe("content");
  });

  it("is content when only the newest commit has text", async () => {
    const a = access([{ "n.md": note("") }, { "n.md": note("hello\n") }]);
    expect(await repoHistoryOf(a, ID)).toBe("content");
  });

  it("is blank when every commit of the file is blank", async () => {
    const a = access([{ "n.md": note("") }, { "n.md": note("  \n") }]);
    expect(await repoHistoryOf(a, ID)).toBe("blank");
  });
});
