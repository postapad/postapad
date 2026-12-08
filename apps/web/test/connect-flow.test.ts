import { describe, expect, it } from "vitest";
import { ConnectFlow, connectErrorId, type ConnectDeps } from "../src/collab/connect-flow";
import type { RemoteVaultRecord } from "../src/storage/remote-vaults";

class FakeServerError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "RemoteServerError";
  }
}

const record: RemoteVaultRecord = {
  url: "https://notes.example.com",
  serverKey: "0".repeat(64),
  fingerprint: "11111 22222 33333 44444 55555 66666",
  vault: "team",
  role: "editor",
  deviceId: "d",
  addedAt: 1,
};

function setup(over: Partial<ConnectDeps> = {}) {
  const log: string[] = [];
  let draft: string | null = null;
  const deps: ConnectDeps = {
    addServer: (raw) => {
      log.push(`add ${raw}`);
      return raw.startsWith("https://")
        ? { result: "added", url: raw.replace(/\/$/, "") }
        : { result: "invalid", url: null };
    },
    serverNeedsReload: () => false,
    probeServer: (url) => {
      log.push(`probe ${url}`);
      return Promise.resolve({ url, fingerprint: record.fingerprint, serverKey: record.serverKey });
    },
    joinServerVault: (o) => {
      log.push(`join ${o.code} ${o.name} ${o.expectedFingerprint ?? "-"} ${o.verifiedKey ?? "-"}`);
      return Promise.resolve([record]);
    },
    reload: () => {
      log.push("reload");
      return Promise.resolve();
    },
    readDraft: () => draft,
    writeDraft: (u) => {
      draft = u;
    },
    defaultName: () => "Desk",
    ...over,
  };
  return {
    flow: new ConnectFlow(deps),
    log,
    draft: () => draft,
    setDraft: (u: string) => {
      draft = u;
    },
  };
}

describe("ConnectFlow", () => {
  it("goes address -> verify -> done", async () => {
    const { flow, log } = setup();
    flow.setAddress("https://notes.example.com/");
    await flow.submitAddress();
    expect(flow.state.step).toBe("verify");
    expect(flow.state.fingerprint).toBe(record.fingerprint);
    flow.setCode("abc");
    flow.setConfirmed(true);
    await flow.submitJoin();
    expect(flow.state.step).toBe("done");
    expect(flow.state.joined).toEqual([record]);
    expect(flow.state.code).toBe("");
    expect(log).toEqual([
      "add https://notes.example.com/",
      "probe https://notes.example.com",
      `join abc Desk ${record.fingerprint} ${record.serverKey}`,
    ]);
  });

  it("refuses a bad address and stays on the first step", async () => {
    const { flow } = setup();
    flow.setAddress("notes.example.com");
    await flow.submitAddress();
    expect(flow.state.step).toBe("address");
    expect(flow.state.error).toBe("bad-address");
  });

  it("asks for a reload first, keeps the address over it and resumes", async () => {
    const { flow, draft, log } = setup({ serverNeedsReload: () => true });
    flow.setAddress("https://notes.example.com");
    await flow.submitAddress();
    expect(flow.state.step).toBe("reload");
    expect(draft()).toBe("https://notes.example.com");
    expect(log.some((l) => l.startsWith("probe"))).toBe(false);
  });

  it("resumes at the fingerprint step after the reload", async () => {
    const s = setup();
    s.setDraft("https://notes.example.com");
    await s.flow.resume();
    expect(s.flow.state.step).toBe("verify");
    expect(s.draft()).toBeNull();
  });

  it("needs the code, a name and a fingerprint check before joining", async () => {
    const { flow, log } = setup();
    flow.setAddress("https://notes.example.com");
    await flow.submitAddress();
    await flow.submitJoin();
    expect(flow.state.error).toBe("need-code");
    flow.setCode("abc");
    flow.setName("  ");
    await flow.submitJoin();
    expect(flow.state.error).toBe("need-name");
    flow.setName("Laptop");
    await flow.submitJoin();
    expect(flow.state.error).toBe("need-confirm");
    expect(log.some((l) => l.startsWith("join"))).toBe(false);
    flow.setExpected(" 11111 22222 33333 44444 55555 66666 ");
    await flow.submitJoin();
    expect(flow.state.step).toBe("done");
    expect(log.at(-1)).toBe(
      `join abc Laptop 11111 22222 33333 44444 55555 66666 ${record.serverKey}`,
    );
  });

  it.each([
    ["wrong-server", "wrong-server"],
    ["invite-rejected", "invite-rejected"],
    ["unreachable", "unreachable"],
    ["outcome-unknown", "outcome-unknown"],
    ["already-member", "already-member"],
  ] as const)("shows %s from the server and stays on the step", async (code, id) => {
    const { flow } = setup({
      joinServerVault: () => Promise.reject(new FakeServerError(code)),
    });
    flow.setAddress("https://notes.example.com");
    await flow.submitAddress();
    flow.setCode("abc");
    flow.setConfirmed(true);
    await flow.submitJoin();
    expect(flow.state.step).toBe("verify");
    expect(flow.state.error).toBe(id);
    expect(flow.state.busy).toBe(false);
  });

  it("returns to the address step when the server cannot be reached", async () => {
    const { flow } = setup({
      probeServer: () => Promise.reject(new FakeServerError("unreachable")),
    });
    flow.setAddress("https://notes.example.com");
    await flow.submitAddress();
    expect(flow.state.step).toBe("address");
    expect(flow.state.error).toBe("unreachable");
  });

  it("maps unknown errors to a generic one", () => {
    expect(connectErrorId(new Error("x"))).toBe("other");
    expect(connectErrorId(new FakeServerError("removed"))).toBe("other");
  });

  it("restart clears the steps but keeps the device name", async () => {
    const { flow } = setup();
    flow.setAddress("https://notes.example.com");
    await flow.submitAddress();
    flow.setName("Mine");
    flow.restart();
    expect(flow.state.step).toBe("address");
    expect(flow.state.address).toBe("");
    expect(flow.state.name).toBe("Mine");
  });

  it("joins with the key and fingerprint that were shown, never a fresh probe", async () => {
    const { flow, log } = setup();
    flow.setAddress("https://notes.example.com");
    await flow.submitAddress();
    flow.setCode("abc");
    flow.setConfirmed(true);
    await flow.submitJoin();
    expect(log.filter((l) => l.startsWith("probe"))).toHaveLength(1);
    expect(log.at(-1)).toContain(record.serverKey);
  });
});
