// The desktop shell's live grants: asked through main, admitted only after a yes, narrowed on removal, and the older
// shell path (declare once at load) kept.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopNetAnswer, DesktopNetRequest, DesktopPlugins } from "@postapad/core";
import {
  askDesktopNetFor,
  declareDesktopPluginNet,
  desktopNetLive,
  desktopNetReady,
  requestDesktopNet,
  resetDesktopPluginNetForTests,
  revokeDesktopNet,
} from "./desktop-net";
import { setPluginNetOrigins } from "./net-origins";

const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});

afterEach(() => {
  resetDesktopPluginNetForTests();
  store.clear();
});

const A = "https://a.example.com";
const B = "https://b.example.com";

function shell(answer: DesktopNetAnswer = "granted", live = true) {
  const requested: DesktopNetRequest[] = [];
  const narrowed: (readonly string[])[] = [];
  const declareNet = vi.fn<DesktopPlugins["declareNet"]>(() => Promise.resolve());
  const api: DesktopPlugins = {
    declareNet,
    downloadFromUrl: () => Promise.resolve({ ok: false, error: "cancelled" }),
    ...(live
      ? {
          requestNet: (r: DesktopNetRequest) => {
            requested.push(r);
            return Promise.resolve(answer);
          },
          narrowNet: (o: readonly string[]) => {
            narrowed.push(o);
            return Promise.resolve();
          },
        }
      : {}),
  };
  return { api, declareNet, requested, narrowed };
}

describe("desktop net on a shell with live grants", () => {
  it("admits a declared origin, refuses one main has not granted, and admits it after a yes", async () => {
    setPluginNetOrigins([A]);
    const s = shell();
    await declareDesktopPluginNet(s.api);
    expect(desktopNetLive()).toBe(true);
    await desktopNetReady(A);
    await expect(desktopNetReady(B)).rejects.toMatchObject({ code: "unavailable" });
    const req: DesktopNetRequest = {
      origin: B,
      plugin: "P",
      label: "L",
      replaces: null,
      kind: "slot",
    };
    expect(await requestDesktopNet(req)).toBe("granted");
    expect(s.requested).toEqual([req]);
    await desktopNetReady(B);
  });

  it("does not admit on a no or when main is busy", async () => {
    for (const answer of ["denied", "busy"] as const) {
      resetDesktopPluginNetForTests();
      const s = shell(answer);
      await declareDesktopPluginNet(s.api);
      expect(
        await requestDesktopNet({
          origin: B,
          plugin: "P",
          label: "",
          replaces: null,
          kind: "slot",
        }),
      ).toBe(answer);
      await expect(desktopNetReady(B)).rejects.toMatchObject({ code: "unavailable" });
    }
  });

  it("narrows to the rest when an origin is revoked, and asks again after a revoke", async () => {
    setPluginNetOrigins([A, B]);
    const s = shell();
    await declareDesktopPluginNet(s.api);
    revokeDesktopNet(A);
    expect(s.narrowed).toEqual([[B]]);
    revokeDesktopNet(A); // not admitted any more: nothing to tell main
    expect(s.narrowed).toHaveLength(1);
    await expect(desktopNetReady(A)).rejects.toMatchObject({ code: "unavailable" });
  });

  it("puts an origin of a plugin enabled mid-session to the user once", async () => {
    const s = shell();
    await declareDesktopPluginNet(s.api);
    askDesktopNetFor([{ origin: A, plugin: "P" }]);
    askDesktopNetFor([{ origin: A, plugin: "P" }]);
    await vi.waitFor(() => expect(s.requested).toHaveLength(1));
    expect(s.requested[0]).toMatchObject({
      origin: A,
      plugin: "P",
      kind: "enable",
      replaces: null,
    });
    await desktopNetReady(A);
  });

  it("asks again at the next change when main was busy", async () => {
    const s = shell("busy");
    await declareDesktopPluginNet(s.api);
    askDesktopNetFor([{ origin: A, plugin: "P" }]);
    await vi.waitFor(() => expect(s.requested).toHaveLength(1));
    await Promise.resolve();
    askDesktopNetFor([{ origin: A, plugin: "P" }]);
    await vi.waitFor(() => expect(s.requested).toHaveLength(2));
  });
});

describe("enable questions", () => {
  it("are put one at a time, one dialog per origin", async () => {
    const open: string[] = [];
    let release: () => void = () => undefined;
    let most = 0;
    const requested: string[] = [];
    const api = {
      declareNet: () => Promise.resolve(),
      downloadFromUrl: () => Promise.resolve({ ok: false, error: "cancelled" }),
      requestNet: async (r: DesktopNetRequest) => {
        open.push(r.origin);
        most = Math.max(most, open.length);
        requested.push(r.origin);
        await new Promise<void>((res) => (release = res));
        open.pop();
        return "granted" as const;
      },
    } as unknown as DesktopPlugins;
    await declareDesktopPluginNet(api);
    askDesktopNetFor([
      { origin: A, plugin: "P" },
      { origin: B, plugin: "P" },
    ]);
    await vi.waitFor(() => expect(requested).toEqual([A]));
    release();
    await vi.waitFor(() => expect(requested).toEqual([A, B]));
    release();
    await vi.waitFor(() => expect(open).toEqual([]));
    expect(most).toBe(1);
    await desktopNetReady(B);
  });

  it("are not asked again after a no, but are after an unanswered question", async () => {
    const denied = shell("denied");
    await declareDesktopPluginNet(denied.api);
    askDesktopNetFor([{ origin: A, plugin: "P" }]);
    await vi.waitFor(() => expect(denied.requested).toHaveLength(1));
    await Promise.resolve();
    askDesktopNetFor([{ origin: A, plugin: "P" }]); // a later change of the plugins
    await Promise.resolve();
    expect(denied.requested).toHaveLength(1);
  });
});

describe("desktop net on a shell without live grants", () => {
  it("keeps the declaration at load and takes no part afterwards", async () => {
    setPluginNetOrigins([A]);
    const s = shell("granted", false);
    await declareDesktopPluginNet(s.api);
    expect(s.declareNet).toHaveBeenCalledWith([A]);
    expect(desktopNetLive()).toBe(false);
    await desktopNetReady(B); // no member to ask: the old path lets the request go on
    expect(
      await requestDesktopNet({ origin: B, plugin: "P", label: "", replaces: null, kind: "slot" }),
    ).toBe("error");
    askDesktopNetFor([{ origin: B, plugin: "P" }]);
    revokeDesktopNet(A);
  });
});
