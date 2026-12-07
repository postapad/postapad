import { describe, expect, it } from "vitest";
import { MIN_SHELL, SHELL_API } from "@postapad/core";
import { detectDesktop, selectPlatform } from "./index";
import { fakeDesktop, IDLE_WEB_STATE } from "../desktop/fake-api";

describe("platform selection", () => {
  it("is the browser when the shell did not expose its API", () => {
    const p = selectPlatform({});
    expect(p.kind).toBe("web");
    expect(p.hasPwa).toBe(true);
    expect(p.desktop).toBeNull();
  });

  it("is the desktop app when postapadDesktop is present", () => {
    const f = fakeDesktop();
    const p = selectPlatform({ postapadDesktop: f.api });
    expect(p.kind).toBe("desktop");
    expect(p.hasPwa).toBe(false);
    expect(p.desktop).toBe(f.api);
  });

  it("ignores an API that is older than this build understands or malformed", () => {
    const f = fakeDesktop();
    expect(detectDesktop({ postapadDesktop: { ...f.api, shellApi: 0 } })).toBeNull();
    expect(detectDesktop({ postapadDesktop: "yes" })).toBeNull();
    expect(detectDesktop({ postapadDesktop: { shellApi: 1 } })).toBeNull();
  });

  it("accepts any shell from MIN_SHELL on, also older or newer than this build's SHELL_API", () => {
    const f = fakeDesktop();
    expect(MIN_SHELL).toBe(4);
    expect(MIN_SHELL).toBeLessThanOrEqual(SHELL_API);
    expect(detectDesktop({ postapadDesktop: { ...f.api, shellApi: 3 } })).toBeNull();
    for (const shellApi of [4, 5, 6, 7]) {
      const api = { ...f.api, shellApi };
      expect(detectDesktop({ postapadDesktop: api }), String(shellApi)).toBe(api);
    }
  });

  it("accepts a shell without the optional webLayer group", () => {
    const f = fakeDesktop({ webLayer: false });
    expect(f.api.webLayer).toBeUndefined();
    expect(detectDesktop({ postapadDesktop: f.api })).toBe(f.api);
  });

  it("round-trips the webLayer group of the fake shell", async () => {
    const f = fakeDesktop();
    const web = detectDesktop({ postapadDesktop: f.api })?.webLayer;
    if (!web) throw new Error("webLayer missing");
    expect(await web.state()).toEqual(IDLE_WEB_STATE);

    const states: string[] = [];
    const tokens: string[] = [];
    const offState = web.onState((s) => states.push(s.state));
    const offPrepare = web.onPrepare((t) => {
      tokens.push(t);
      web.prepared(t);
    });
    const ready = {
      state: "ready",
      version: "2.0.0",
      running: { id: null, version: "1.0.0", source: "embedded" },
    } as const;
    f.setWebState(ready);
    expect(await web.state()).toEqual(ready);
    await web.download();
    await web.cancel();
    await web.apply();
    f.prepare("0123456789abcdef");
    await web.applyAnyway();
    web.booted("2.0.0+0123456789ab");
    web.bootFailed(null);
    offState();
    offPrepare();
    f.setWebState(IDLE_WEB_STATE);
    f.prepare("fedcba9876543210");

    expect(states).toEqual(["ready"]);
    expect(tokens).toEqual(["0123456789abcdef"]);
    expect(f.webCalls).toEqual([
      "download",
      "cancel",
      "apply",
      "prepared:0123456789abcdef",
      "applyAnyway",
      "booted:2.0.0+0123456789ab",
      "bootFailed:null",
    ]);
  });

  it("opens outside links through the shell on desktop", async () => {
    const f = fakeDesktop();
    const seen: string[] = [];
    f.api.openExternal = (u) => {
      seen.push(u);
      return Promise.resolve(true);
    };
    await selectPlatform({ postapadDesktop: f.api }).openExternal("https://example.com/");
    expect(seen).toEqual(["https://example.com/"]);
  });
});
