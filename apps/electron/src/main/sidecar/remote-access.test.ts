import { describe, expect, it } from "vitest";
import type { RemoteAccessState, RemoteBind } from "@postapad/core";
import {
  RemoteAccess,
  bindAddress,
  checkAdminCall,
  isTailscaleAddress,
  needsConfirmation,
  readRemoteStore,
  remoteError,
  tailscaleAddress,
  type NetInterfaces,
  type StoredRemote,
} from "./remote-access";
import { remoteQuestion } from "./remote-question";

const LAN_ONLY: NetInterfaces = {
  lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
  eth0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
};
const WITH_TS: NetInterfaces = {
  ...LAN_ONLY,
  tailscale0: [
    { address: "fd7a:115c:a1e0::1234", family: "IPv6", internal: false },
    { address: "100.101.102.103", family: "IPv4", internal: false },
  ],
};

describe("bind choice", () => {
  it("recognises Tailscale addresses only", () => {
    for (const a of [
      "100.64.0.1",
      "100.127.255.254",
      "fd7a:115c:a1e0::1",
      "FD7A:115C:A1E0:ab::2",
    ]) {
      expect(isTailscaleAddress(a), a).toBe(true);
    }
    for (const a of [
      "100.63.0.1",
      "100.128.0.1",
      "192.168.1.1",
      "10.0.0.1",
      "fd7a:115c:a1e1::1",
      "::1",
      "100.64.0.999",
    ]) {
      expect(isTailscaleAddress(a), a).toBe(false);
    }
  });

  it("prefers the IPv4 Tailscale address and finds none on a LAN-only machine", () => {
    expect(tailscaleAddress(WITH_TS)).toBe("100.101.102.103");
    expect(tailscaleAddress(LAN_ONLY)).toBeNull();
    expect(
      tailscaleAddress({ ts: [{ address: "fd7a:115c:a1e0::9", family: 6, internal: false }] }),
    ).toBe("fd7a:115c:a1e0::9");
  });

  it("maps each choice to one listen address; loopback is the only one without a question", () => {
    expect(bindAddress({ bind: "loopback", port: 8787 }, WITH_TS)).toEqual({
      ok: true,
      bind: "127.0.0.1:8787",
    });
    expect(bindAddress({ bind: "lan", port: 9000 }, WITH_TS)).toEqual({
      ok: true,
      bind: "0.0.0.0:9000",
    });
    expect(bindAddress({ bind: "tailscale", port: 9000 }, WITH_TS)).toEqual({
      ok: true,
      bind: "100.101.102.103:9000",
    });
    expect(
      bindAddress(
        { bind: "tailscale", port: 9000 },
        { ts: [{ address: "fd7a:115c:a1e0::9", family: "IPv6", internal: false }] },
      ),
    ).toEqual({ ok: true, bind: "[fd7a:115c:a1e0::9]:9000" });
    expect(bindAddress({ bind: "tailscale", port: 9000 }, LAN_ONLY)).toEqual({
      ok: false,
      error: "no-tailscale",
    });
    expect(needsConfirmation("loopback")).toBe(false);
    expect(needsConfirmation("lan")).toBe(true);
    expect(needsConfirmation("tailscale")).toBe(true);
  });

  it("maps engine errors", () => {
    expect(remoteError("already-exists")).toBe("port-in-use");
    expect(remoteError("unsupported")).toBe("unsupported");
    expect(remoteError("unknown-method")).toBe("unsupported");
    expect(remoteError("unavailable")).toBe("failed");
  });

  it("asks in both languages, with the port and without any address", () => {
    for (const lang of ["en", "ko"] as const) {
      for (const bind of ["lan", "tailscale"] as RemoteBind[]) {
        const q = remoteQuestion(bind, 9123, lang);
        expect(q.detail).toContain("9123");
        expect(q.buttons).toHaveLength(2);
        expect(`${q.message} ${q.detail}`).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
      }
    }
  });
});

describe("stored config and admin calls", () => {
  it("keeps only well-formed entries", () => {
    expect(
      readRemoteStore({
        good: { enabled: true, config: { bind: "lan", port: 9000 } },
        "bad/id": { enabled: true, config: { bind: "lan", port: 9000 } },
        badPort: { enabled: true, config: { bind: "lan", port: 80 } },
        badBind: { enabled: false, config: { bind: "0.0.0.0", port: 9000 } },
        noFlag: { config: { bind: "loopback", port: 9000 } },
      }),
    ).toEqual({ good: { enabled: true, config: { bind: "lan", port: 9000 } } });
    expect(readRemoteStore(null)).toEqual({});
    expect(readRemoteStore([1])).toEqual({});
  });

  it("accepts only the owner methods with small plain params", () => {
    expect(checkAdminCall({ method: "members.list", params: {} })).toEqual({
      method: "members.list",
      params: {},
    });
    for (const bad of [
      null,
      { method: "purge", params: {} },
      { method: "members.list" },
      { method: "members.list", params: [] },
      { method: "members.list", params: {}, x: 1 },
      { method: "invites.create", params: { pad: "x".repeat(5000) } },
    ]) {
      expect(checkAdminCall(bad)).toBeNull();
    }
  });
});

/** A fake engine and store around the service. */
function rig(
  opts: {
    vault?: string | null;
    confirm?: boolean;
    serveErrors?: Record<string, string>;
    ifaces?: NetInterfaces;
  } = {},
) {
  const calls: Record<string, unknown>[] = [];
  const asked: RemoteBind[] = [];
  const pushed: RemoteAccessState[] = [];
  let saved: Record<string, StoredRemote> = {};
  let running: string | null = null;
  const svc = new RemoteAccess({
    serve: (params) => {
      calls.push({ ...params });
      const err = opts.serveErrors?.[String(params.op)];
      if (err !== undefined) return Promise.reject(new Error(err));
      if (params.op === "start") running = String(params.bind);
      if (params.op === "stop") running = null;
      if (params.op === "admin") return Promise.resolve([{ deviceId: "d1" }]);
      return Promise.resolve({
        running: running !== null,
        address: running,
        fingerprint: running === null ? null : "fp-1",
      });
    },
    currentVaultId: () => Promise.resolve(opts.vault === undefined ? "v1" : opts.vault),
    dataDir: (id) => `/user-data/remote-access/${id}`,
    interfaces: () => opts.ifaces ?? WITH_TS,
    confirm: (bind) => {
      asked.push(bind);
      return Promise.resolve(opts.confirm ?? true);
    },
    load: () => Promise.resolve(JSON.parse(JSON.stringify(saved)) as unknown),
    save: (v) => {
      saved = v;
      return Promise.resolve();
    },
    changed: (s) => pushed.push(s),
    log: { info: () => undefined, error: () => undefined },
  });
  return { svc, calls, asked, pushed, saved: () => saved };
}

describe("RemoteAccess", () => {
  it("is off by default and starts on loopback without a question", async () => {
    const r = rig();
    const off = await r.svc.state();
    expect(off).toMatchObject({ available: true, enabled: false, running: false, error: null });
    expect(off.config).toEqual({ bind: "loopback", port: 8787 });
    const on = await r.svc.start({ bind: "loopback", port: 8787 });
    expect(r.asked).toEqual([]);
    expect(on).toMatchObject({
      enabled: true,
      running: true,
      address: "127.0.0.1:8787",
      fingerprint: "fp-1",
    });
    expect(r.calls[1]).toEqual({
      op: "start",
      bind: "127.0.0.1:8787",
      dataDir: "/user-data/remote-access/v1",
    });
    expect(r.saved()).toEqual({ v1: { enabled: true, config: { bind: "loopback", port: 8787 } } });
    expect(r.pushed.at(-1)?.running).toBe(true);
  });

  it("asks before listening beyond this computer and does nothing on a no", async () => {
    const r = rig({ confirm: false });
    const s = await r.svc.start({ bind: "lan", port: 9000 });
    expect(r.asked).toEqual(["lan"]);
    expect(s).toMatchObject({ running: false, enabled: false, error: "declined" });
    expect(r.calls.some((c) => c.op === "start")).toBe(false);
    expect(r.saved()).toEqual({});
  });

  it("reports a missing Tailscale address and a taken port without remembering them", async () => {
    const noTs = rig({ ifaces: LAN_ONLY });
    const t = await noTs.svc.start({ bind: "tailscale", port: 9000 });
    expect(t).toMatchObject({ running: false, error: "no-tailscale", enabled: false });
    expect(noTs.calls.some((c) => c.op === "start")).toBe(false);
    expect(noTs.asked).toEqual([]);
    const r = rig({ serveErrors: { start: "already-exists" } });
    const s = await r.svc.start({ bind: "loopback", port: 8787 });
    expect(s).toMatchObject({ running: false, error: "port-in-use", enabled: false });
    expect(r.saved()).toEqual({});
  });

  it("stops, remembers off, and keeps the chosen config", async () => {
    const r = rig();
    await r.svc.start({ bind: "tailscale", port: 9100 });
    expect(r.calls.find((c) => c.op === "start")?.bind).toBe("100.101.102.103:9100");
    const s = await r.svc.stop();
    expect(s).toMatchObject({
      running: false,
      enabled: false,
      config: { bind: "tailscale", port: 9100 },
    });
    expect(r.saved().v1?.enabled).toBe(false);
  });

  it("starts again when the vault opens only if it was turned on, with the same address and no question", async () => {
    const r = rig();
    await r.svc.vaultOpened();
    expect(r.calls.some((c) => c.op === "start")).toBe(false);
    await r.svc.start({ bind: "lan", port: 9000 });
    expect(r.asked).toEqual(["lan"]);
    r.calls.length = 0;
    await r.svc.vaultOpened();
    expect(r.calls.find((c) => c.op === "start")?.bind).toBe("0.0.0.0:9000");
    expect(r.asked).toEqual(["lan"]);
  });

  it("says when no vault is open or the engine has no server", async () => {
    expect((await rig({ vault: null }).svc.state()).error).toBe("no-vault");
    const old = rig({ serveErrors: { status: "unsupported" } });
    expect(await old.svc.state()).toMatchObject({ available: false, error: "unsupported" });
  });

  it("runs owner methods and returns the engine's error code instead of throwing", async () => {
    const r = rig();
    expect(await r.svc.admin("members.list", {})).toEqual({
      ok: true,
      value: [{ deviceId: "d1" }],
    });
    const failing = rig({ serveErrors: { admin: "unavailable" } });
    expect(await failing.svc.admin("invites.list", {})).toEqual({ ok: false, code: "unavailable" });
  });
});
