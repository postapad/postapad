import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  status: ((): {
    state: string;
    target: { owner: string; name: string; branch: string } | null;
  } => ({
    state: "signed-in",
    target: { owner: "o", name: "n", branch: "main" },
  }))(),
  transport: { id: "transport" },
  anchors: vi.fn<(t: unknown, branch: string, ids?: readonly string[]) => Promise<string[]>>(() =>
    Promise.resolve(["line"]),
  ),
  access: vi.fn(),
}));

vi.mock("../git/backup-store", () => ({
  getGitAccess: () => {
    h.access();
    return {
      connection: {
        status: () => Promise.resolve(h.status),
        transport: () => Promise.resolve(h.transport),
      },
    };
  },
}));
vi.mock("../git/ledger-anchors", () => ({ gitLedgerAnchors: h.anchors }));

import { connectedGitAnchors } from "./git-anchors";

beforeEach(() => {
  h.status = { state: "signed-in", target: { owner: "o", name: "n", branch: "main" } };
  h.anchors.mockClear();
});

describe("connectedGitAnchors", () => {
  it("reads the heads of the connected branch", async () => {
    expect(await connectedGitAnchors(["L1"])).toEqual({ anchors: ["line"], failed: false });
    expect(h.anchors).toHaveBeenCalledWith(h.transport, "main", ["L1"]);
  });

  it("makes no request while signed out or without a repository", async () => {
    h.status = { state: "signed-out", target: null };
    expect(await connectedGitAnchors()).toEqual({ anchors: [], failed: false });
    h.status = { state: "signed-in", target: null };
    expect(await connectedGitAnchors()).toEqual({ anchors: [], failed: false });
    expect(h.anchors).not.toHaveBeenCalled();
  });

  it("gives no anchors and says so when anything fails", async () => {
    h.access.mockImplementationOnce(() => {
      throw new Error("no git on this build");
    });
    expect(await connectedGitAnchors()).toEqual({ anchors: [], failed: true });
  });

  it("says so when the repository cannot be read", async () => {
    h.anchors.mockRejectedValueOnce(new Error("offline"));
    expect(await connectedGitAnchors()).toEqual({ anchors: [], failed: true });
  });
});
