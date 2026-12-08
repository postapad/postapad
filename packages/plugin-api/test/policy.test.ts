import { describe, expect, it } from "vitest";
import {
  bootCounterBeforeLoad,
  checkApiCompatibility,
  effectivePermissions,
  isAvailableIn,
  isNetOrigin,
  needsConsent,
  originOf,
  parseApiVersion,
  pendingConsent,
  planPluginStart,
  PLUGIN_API,
  safeModeTrigger,
  shouldOfferSafeMode,
} from "../src/index";

describe("API versioning", () => {
  it("parses major.minor", () => {
    expect(parseApiVersion("1.0")).toEqual({ major: 1, minor: 0 });
    expect(parseApiVersion("12.34")).toEqual({ major: 12, minor: 34 });
    for (const bad of ["1", "1.0.0", "01.0", "1.00", "a.b", "", 1, null]) {
      expect(parseApiVersion(bad)).toBeNull();
    }
  });

  it("needs the same major and a host minor at least the required one", () => {
    expect(PLUGIN_API).toBe("1.0");
    expect(checkApiCompatibility("1.0", "1.0")).toEqual({ ok: true });
    expect(checkApiCompatibility("1.0", "1.3")).toEqual({ ok: true });
    expect(checkApiCompatibility("1.2", "1.3")).toEqual({ ok: true });
    expect(checkApiCompatibility("1.4", "1.3")).toEqual({ ok: false, reason: "host-too-old" });
    expect(checkApiCompatibility("2.0", "1.3")).toEqual({ ok: false, reason: "host-too-old" });
    expect(checkApiCompatibility("1.0", "2.0")).toEqual({ ok: false, reason: "host-too-new" });
    expect(checkApiCompatibility("x", "1.0")).toEqual({ ok: false, reason: "malformed" });
    expect(isAvailableIn("1.1", "1.0")).toBe(false);
    expect(isAvailableIn("1.0", "1.1")).toBe(true);
  });
});

describe("permissions", () => {
  const req = {
    permissions: ["notes.read", "storage", "net"] as const,
    net: ["https://a.example"],
  };

  it("asks only for prompted permissions not yet granted", () => {
    expect(pendingConsent({ ...req, permissions: [...req.permissions] }, undefined)).toEqual({
      permissions: ["notes.read", "net"],
      net: ["https://a.example"],
    });
    expect(needsConsent({ permissions: ["storage"], net: [] }, undefined)).toBe(false);
  });

  it("re-asks when permissions or origins grow, never when they shrink", () => {
    const grant = {
      permissions: ["notes.read" as const, "net" as const],
      net: ["https://a.example"],
    };
    expect(
      needsConsent(
        { permissions: ["notes.read", "net", "storage"], net: ["https://a.example"] },
        grant,
      ),
    ).toBe(false);
    expect(needsConsent({ permissions: ["notes.read"], net: [] }, grant)).toBe(false);
    expect(needsConsent({ permissions: ["notes.read", "items.write"], net: [] }, grant)).toBe(true);
    expect(
      needsConsent(
        { permissions: ["notes.read", "net"], net: ["https://a.example", "https://b.example"] },
        grant,
      ),
    ).toBe(true);
  });

  it("effective = requested ∩ (implicit ∪ granted)", () => {
    const eff = effectivePermissions(
      {
        permissions: ["notes.read", "storage", "net"],
        net: ["https://a.example", "https://b.example"],
      },
      { permissions: ["notes.read", "items.write", "net"], net: ["https://a.example"] },
    );
    expect([...eff.permissions].sort()).toEqual(["net", "notes.read", "storage"]);
    expect([...eff.net]).toEqual(["https://a.example"]);
    const noNet = effectivePermissions(
      { permissions: ["net"], net: ["https://a.example"] },
      { permissions: [], net: ["https://a.example"] },
    );
    expect(noNet.net.size).toBe(0);
  });

  it("normalizes URL origins", () => {
    expect(originOf("https://A.Example/x?y")).toBe("https://a.example");
    expect(originOf("https://a.example:443/")).toBe("https://a.example");
    expect(originOf("http://localhost:11434/api")).toBe("http://localhost:11434");
    expect(originOf("http://a.example/")).toBeNull();
    expect(originOf("https://u:p@a.example/")).toBeNull();
    expect(originOf("javascript:alert(1)")).toBeNull();
    expect(isNetOrigin("http://127.0.0.1:8080")).toBe(true);
    expect(isNetOrigin("https://xn--bj0bj06e.example")).toBe(true);
    expect(isNetOrigin("https://bad_host.example")).toBe(false);
  });
});

describe("safe mode", () => {
  it("detects every trigger", () => {
    expect(safeModeTrigger({ search: "?safe-mode" })).toBe("url");
    expect(safeModeTrigger({ search: "?a=1&safe-mode=1" })).toBe("url");
    expect(safeModeTrigger({ search: "?not-safe-mode" })).toBeNull();
    expect(safeModeTrigger({ argv: ["app", "--safe-mode"] })).toBe("flag");
    expect(safeModeTrigger({ requestedFromMenu: true, search: "?safe-mode" })).toBe("menu");
    expect(safeModeTrigger({})).toBeNull();
  });

  it("loads zero plugins and no plugin frames in safe mode", () => {
    expect(planPluginStart("url", true)).toEqual({
      loadPlugins: false,
      pluginFrameSrc: "'none'",
      banner: true,
    });
    expect(planPluginStart(null, true)).toEqual({
      loadPlugins: true,
      pluginFrameSrc: "plugin-host",
      banner: false,
    });
    expect(planPluginStart(null, false)).toEqual({
      loadPlugins: false,
      pluginFrameSrc: "'none'",
      banner: false,
    });
  });

  it("offers safe mode after two unfinished boots", () => {
    let raw: string | null = null;
    expect(shouldOfferSafeMode(raw)).toBe(false);
    raw = bootCounterBeforeLoad(raw); // boot 1 never reached "booted"
    expect(shouldOfferSafeMode(raw)).toBe(false);
    raw = bootCounterBeforeLoad(raw); // boot 2 likewise
    expect(shouldOfferSafeMode(raw)).toBe(true);
    expect(shouldOfferSafeMode("garbage")).toBe(false);
    expect(bootCounterBeforeLoad("9999")).toBe("9999");
  });
});
