import { beforeEach, describe, expect, it } from "vitest";
import type { StorageEvent } from "@postapad/core";
import { createPreloadTransport } from "./transport";
import { openDesktopBackend } from "./backend";
import { fakeDesktop } from "./fake-api";
import { getDesktopStatus, resetDesktopStatusForTests } from "./status";
import { bannerMessages } from "./messages";
import { defaultFolderLabel, openableRecent } from "./vaults";

beforeEach(() => resetDesktopStatusForTests());

describe("preload transport", () => {
  it("sends only id, method and params (main owns the connection)", () => {
    const f = fakeDesktop();
    createPreloadTransport(f.api).send({ id: 3, conn: 7, method: "list", params: { in: "notes" } });
    expect(f.requests).toEqual([{ id: 3, method: "list", params: { in: "notes" } }]);
  });

  it("delivers frames in order and stops after unsubscribe", () => {
    const f = fakeDesktop();
    const seen: string[] = [];
    const off = createPreloadTransport(f.api).onFrame((fr) => seen.push(fr.t));
    f.push({ t: "status", vault: "ok", watcher: "ok" });
    f.push({ t: "link", state: "down", epoch: 1 });
    off();
    f.push({ t: "link", state: "up", epoch: 2 });
    expect(seen).toEqual(["status", "link"]);
  });

  it("cancel goes to the shell by request id", () => {
    const f = fakeDesktop();
    createPreloadTransport(f.api).cancel?.(7, 12);
    expect(f.cancelled).toEqual([12]);
  });
});

describe("desktop backend", () => {
  it("answers a call through the shell channel", async () => {
    const f = fakeDesktop();
    f.autoReply(() => []);
    const b = await openDesktopBackend(f.api);
    await expect(b.list()).resolves.toEqual([]);
    expect(f.requests[0]).toMatchObject({ method: "list" });
  });

  it("turns an aborted verify-style call into a cancel for main", async () => {
    const f = fakeDesktop();
    const b = (await openDesktopBackend(f.api)) as unknown as {
      verify(o: { signal: AbortSignal }): Promise<unknown>;
    };
    const ctl = new AbortController();
    const p = b.verify({ signal: ctl.signal }).catch(() => undefined);
    ctl.abort();
    expect(f.cancelled).toEqual([f.requests[0]!.id]);
    f.push({
      t: "res",
      id: f.requests[0]!.id,
      conn: 7,
      ok: false,
      error: { code: "cancelled", message: "" },
    });
    await p;
  });

  it("a restart of the storage engine resets listeners and shows the status", async () => {
    const f = fakeDesktop();
    const b = await openDesktopBackend(f.api);
    const events: StorageEvent[] = [];
    b.watch((e) => events.push(e));
    f.push({ t: "link", state: "down", epoch: 1 });
    expect(getDesktopStatus().engine).toBe("down");
    f.push({ t: "link", state: "up", epoch: 2 });
    expect(getDesktopStatus().engine).toBe("up");
    expect(events).toEqual([{ kind: "reset", origin: "external" }]);
  });

  it("delivers a note event from another program as external, and purged then created in order", async () => {
    const f = fakeDesktop();
    const b = await openDesktopBackend(f.api);
    const events: StorageEvent[] = [];
    b.watch((e) => events.push(e));
    f.push({ t: "evt", cause: 0, event: { kind: "note", change: "purged", id: "A" } } as never);
    f.push({ t: "evt", cause: 0, event: { kind: "note", change: "created", id: "A" } } as never);
    expect(events.map((e) => [e.kind, (e as { change?: string }).change, e.origin])).toEqual([
      ["note", "purged", "external"],
      ["note", "created", "external"],
    ]);
  });

  it("tracks watcher and vault status frames", async () => {
    const f = fakeDesktop();
    await openDesktopBackend(f.api);
    f.push({ t: "status", vault: "ok", watcher: "degraded" });
    expect(getDesktopStatus()).toMatchObject({ vault: "ok", watcher: "degraded" });
  });

  it("close asks the shell to close the connection and fails later calls", async () => {
    const f = fakeDesktop();
    const b = await openDesktopBackend(f.api);
    await b.close();
    expect(f.closed).toBe(1);
    await expect(b.list()).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("status banner messages", () => {
  const ok = { engine: "up", vault: "ok", watcher: "ok" } as const;
  it("is empty when all is well", () => expect(bannerMessages(ok)).toEqual([]));
  it("names each problem once", () => {
    expect(bannerMessages({ ...ok, engine: "down" }).map((m) => m.kind)).toEqual(["engine-down"]);
    expect(bannerMessages({ ...ok, vault: "missing" }).map((m) => m.kind)).toEqual([
      "vault-missing",
    ]);
    expect(bannerMessages({ ...ok, vault: "read-only" }).map((m) => m.kind)).toEqual([
      "vault-read-only",
    ]);
    expect(bannerMessages({ ...ok, watcher: "degraded" }).map((m) => m.kind)).toEqual(["watcher"]);
    expect(
      bannerMessages({ engine: "down", vault: "ok", watcher: "off" }).map((m) => m.kind),
    ).toEqual(["engine-down"]);
  });
});

describe("vault helpers", () => {
  it("lists the recent vaults except the open one", () => {
    const a = { id: "a", name: "A", available: true };
    const b = { id: "b", name: "B", available: false };
    expect(openableRecent([a, b], a)).toEqual([b]);
    expect(openableRecent([a, b], null)).toEqual([a, b]);
  });
  it("shows the default folder in the OS spelling", () => {
    expect(defaultFolderLabel("windows")).toBe("Documents\\Postapad");
    expect(defaultFolderLabel("macos")).toBe("Documents/Postapad");
  });
});
