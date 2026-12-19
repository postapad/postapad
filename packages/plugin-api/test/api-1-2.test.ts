import { describe, expect, it } from "vitest";
import { checkPluginRequest, validateManifest, PLUGIN_API } from "../src/index";
import { startFakePlugin } from "../src/testing";
import { validManifest } from "./helpers";

function contributes(extra: Record<string, unknown>) {
  const base = validManifest().contributes as Record<string, unknown>;
  return { ...base, ...extra };
}

const toolbarView = [{ id: "board", title: { en: "Board" }, placement: ["side"], toolbar: true }];

function paths(m: Record<string, unknown>): string[] {
  const r = validateManifest(m);
  return r.ok ? [] : r.errors.map((e) => e.path);
}

describe("API 1.2", () => {
  it("is the host version", () => {
    expect(PLUGIN_API).toBe("1.2");
  });

  it("accepts toolbar views and a settings page from api 1.2", () => {
    const m = validManifest({
      api: "1.2",
      contributes: contributes({ views: toolbarView, settings: { title: { en: "Inbox" } } }),
    });
    const r = validateManifest(m);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.manifest.contributes.views[0]?.toolbar).toBe(true);
      expect(r.manifest.contributes.settings?.title?.en).toBe("Inbox");
    }
    const bare = validateManifest(
      validManifest({ api: "1.2", contributes: contributes({ settings: {} }) }),
    );
    expect(bare.ok).toBe(true);
  });

  it("refuses the new fields below 1.2 and leaves old manifests alone", () => {
    for (const api of ["1.0", "1.1"]) {
      expect(
        paths(validManifest({ api, contributes: contributes({ views: toolbarView }) })),
      ).toContain("contributes.views[0].toolbar");
      expect(paths(validManifest({ api, contributes: contributes({ settings: {} }) }))).toContain(
        "contributes.settings",
      );
      expect(validateManifest(validManifest({ api })).ok).toBe(true);
    }
    const r = validateManifest(validManifest({ api: "1.1" }));
    expect(r.ok && r.manifest.contributes.settings).toBeFalsy();
  });

  it("rejects malformed values", () => {
    const bad = (extra: Record<string, unknown>) =>
      paths(validManifest({ api: "1.2", contributes: contributes(extra) }));
    expect(bad({ views: [{ ...toolbarView[0], toolbar: "yes" }] })).toContain(
      "contributes.views[0].toolbar",
    );
    expect(bad({ settings: "x" })).toContain("contributes.settings");
    expect(bad({ settings: { title: {} } }).length).toBeGreaterThan(0);
  });

  it("accepts contributes.background from api 1.2 when the plugin has the net permission", () => {
    const withNet = { permissions: ["net"], net: ["https://api.example.com"] };
    const ok = validateManifest(
      validManifest({ api: "1.2", ...withNet, contributes: contributes({ background: true }) }),
    );
    expect(ok.ok && ok.manifest.contributes.background).toBe(true);
    const off = validateManifest(
      validManifest({ api: "1.2", contributes: contributes({ background: false }) }),
    );
    expect(off.ok && off.manifest.contributes.background).toBeFalsy();
    // Below 1.2, without `net`, or with a value that is not a boolean: refused.
    expect(
      paths(
        validManifest({ api: "1.1", ...withNet, contributes: contributes({ background: true }) }),
      ),
    ).toContain("contributes.background");
    expect(
      paths(validManifest({ api: "1.2", contributes: contributes({ background: true }) })),
    ).toContain("contributes.background");
    expect(
      paths(validManifest({ api: "1.2", ...withNet, contributes: contributes({ background: 1 }) })),
    ).toContain("contributes.background");
  });

  it("settings.open takes no params and needs 1.2", () => {
    expect(checkPluginRequest("settings.open", {}, { permissions: new Set() }).ok).toBe(true);
    expect(checkPluginRequest("settings.open", { x: 1 }, { permissions: new Set() }).ok).toBe(
      false,
    );
    expect(
      checkPluginRequest("settings.open", {}, { permissions: new Set(), hostApi: "1.1" }),
    ).toMatchObject({
      ok: false,
      error: { code: "unsupported" },
    });
  });

  it("the fake host counts settings.open", async () => {
    const { host, client } = await startFakePlugin({
      manifest: validManifest({ api: "1.2", contributes: contributes({ settings: {} }) }),
    });
    await client.call("settings.open", {});
    expect(host.settingsOpened).toBe(1);
  });

  it("checks the top-bar icon strictly", () => {
    const view = (icon: unknown, extra: Record<string, unknown> = {}) =>
      paths(
        validManifest({
          api: "1.2",
          contributes: contributes({ views: [{ ...toolbarView[0], icon, ...extra }] }),
        }),
      );
    expect(view("calendar")).toEqual([]);
    expect(view({ path: "M4 4h16v16H4z M8 12l3 3 5-6" })).toEqual([]);
    for (const bad of [
      "nope",
      "https://example.com/i.svg",
      { path: "<svg onload=x>" },
      { path: "M0 0 L1 1 url(http://x)" },
      { path: "L1 1" },
      { path: "M" + "1".repeat(400) },
      { path: "M0 0", extra: 1 },
      { href: "x" },
      42,
    ])
      expect(view(bad)).toContain("contributes.views[0].icon");
    expect(view("calendar", { toolbar: undefined })).toContain("contributes.views[0].icon");
    expect(
      paths(
        validManifest({
          api: "1.1",
          contributes: contributes({ views: [{ ...toolbarView[0], icon: "pin" }] }),
        }),
      ),
    ).toContain("contributes.views[0].icon");
  });
});
