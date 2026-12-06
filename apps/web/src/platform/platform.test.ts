import { describe, expect, it } from "vitest";
import { detectDesktop, selectPlatform } from "./index";
import { fakeDesktop } from "../desktop/fake-api";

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
