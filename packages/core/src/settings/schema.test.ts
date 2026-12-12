import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  MAX_RELAYS,
  isProfileSettingField,
  mergeIntoRawText,
  normalizeSettings,
  parseRaw,
} from "./schema";

describe("schema", () => {
  it("defaults for empty/missing/corrupt input", () => {
    expect(normalizeSettings({})).toEqual(DEFAULT_SETTINGS);
    expect(parseRaw(null)).toEqual({ raw: {}, corrupt: false });
    expect(parseRaw("{oops")).toEqual({ raw: {}, corrupt: true });
    expect(parseRaw("[1]").corrupt).toBe(true);
    expect(parseRaw("42").corrupt).toBe(true);
  });
  it("defaults the file naming to the plain title strategy", () => {
    expect(DEFAULT_SETTINGS.filenameMode).toBe("title");
    expect(normalizeSettings({}).filenameMode).toBe("title");
  });
  it("accepts every editor view, Formatted by default", () => {
    expect(DEFAULT_SETTINGS.editorMode).toBe("formatted");
    for (const m of ["markdown", "formatted", "full"] as const)
      expect(normalizeSettings({ editorMode: m }).editorMode).toBe(m);
    expect(normalizeSettings({ editorMode: "wysiwyg" }).editorMode).toBe("formatted");
  });
  it("keeps the start-up update check off unless a stored boolean turns it on", () => {
    expect(DEFAULT_SETTINGS.checkUpdatesOnStart).toBe(false);
    expect(normalizeSettings({ checkUpdatesOnStart: "true" }).checkUpdatesOnStart).toBe(false);
    expect(normalizeSettings({ checkUpdatesOnStart: true }).checkUpdatesOnStart).toBe(true);
  });

  it("keeps link preview and embeds off unless a stored boolean turns them on", () => {
    expect(DEFAULT_SETTINGS.linkPreview).toBe(false);
    expect(DEFAULT_SETTINGS.embeds).toBe(false);
    expect(normalizeSettings({ linkPreview: "yes", embeds: 1 })).toEqual(DEFAULT_SETTINGS);
    const on = normalizeSettings({ linkPreview: true, embeds: true });
    expect([on.linkPreview, on.embeds]).toEqual([true, true]);
  });
  it("rejects bad types and enum junk per field", () => {
    const s = normalizeSettings({ lang: 5, theme: "neon", filenameMode: ["x"] });
    expect(s).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ lang: "ko", theme: "dark", filenameMode: "id" })).toEqual({
      ...DEFAULT_SETTINGS,
      lang: "ko",
      theme: "dark",
      filenameMode: "id",
    });
    expect(normalizeSettings({ lang: "ko", theme: "bad" }).lang).toBe("ko");
  });
  it("ui scale, sidebar width and visibility are validated per field", () => {
    expect(normalizeSettings({ uiScale: 1.25 }).uiScale).toBe(1.25);
    expect(normalizeSettings({ uiScale: 1.3 }).uiScale).toBe(1);
    expect(normalizeSettings({ uiScale: "2" }).uiScale).toBe(1);
    expect(normalizeSettings({ sidebarWidth: 9999 }).sidebarWidth).toBe(520);
    expect(normalizeSettings({ sidebarWidth: 10 }).sidebarWidth).toBe(180);
    expect(normalizeSettings({ sidebarWidth: NaN }).sidebarWidth).toBe(260);
    expect(normalizeSettings({ sidebarVisible: false }).sidebarVisible).toBe(false);
    expect(normalizeSettings({ sidebarVisible: "no" }).sidebarVisible).toBe(true);
  });
  it("AI panel position, dock and width are validated per field", () => {
    expect(DEFAULT_SETTINGS.aiPanelPosition).toBe("bottom");
    expect(normalizeSettings({ aiPanelPosition: "right" }).aiPanelPosition).toBe("right");
    expect(normalizeSettings({ aiPanelPosition: "window" }).aiPanelPosition).toBe("window");
    expect(normalizeSettings({ aiPanelPosition: "left" }).aiPanelPosition).toBe("bottom");
    expect(normalizeSettings({ aiPanelDock: "right" }).aiPanelDock).toBe("right");
    expect(normalizeSettings({ aiPanelDock: "window" }).aiPanelDock).toBe("bottom");
    expect(DEFAULT_SETTINGS.aiPanelTab).toBe("tasks");
    expect(normalizeSettings({ aiPanelTab: "chat" }).aiPanelTab).toBe("chat");
    expect(normalizeSettings({ aiPanelTab: "other" }).aiPanelTab).toBe("tasks");
    expect(normalizeSettings({ aiPanelWidth: 9999 }).aiPanelWidth).toBe(720);
    expect(normalizeSettings({ aiPanelWidth: 10 }).aiPanelWidth).toBe(280);
    expect(normalizeSettings({ aiPanelWidth: "400" }).aiPanelWidth).toBe(380);
  });
  it("resolveStamps defaults to on and is validated", () => {
    expect(DEFAULT_SETTINGS.resolveStamps).toBe(true);
    expect(normalizeSettings({ resolveStamps: false }).resolveStamps).toBe(false);
    expect(normalizeSettings({ resolveStamps: "no" }).resolveStamps).toBe(true);
  });
  it("noteEmbedDisplay defaults to inline and accepts only link or inline", () => {
    expect(DEFAULT_SETTINGS.noteEmbedDisplay).toBe("inline");
    expect(normalizeSettings({ noteEmbedDisplay: "link" }).noteEmbedDisplay).toBe("link");
    expect(normalizeSettings({ noteEmbedDisplay: "box" }).noteEmbedDisplay).toBe("inline");
  });
  it("noteEmbedEdit defaults to off and accepts only true", () => {
    expect(DEFAULT_SETTINGS.noteEmbedEdit).toBe(false);
    expect(normalizeSettings({ noteEmbedEdit: true }).noteEmbedEdit).toBe(true);
    expect(normalizeSettings({ noteEmbedEdit: "yes" }).noteEmbedEdit).toBe(false);
  });

  it("showFrontmatter defaults to off and is validated", () => {
    expect(DEFAULT_SETTINGS.showFrontmatter).toBe(false);
    expect(normalizeSettings({ showFrontmatter: true }).showFrontmatter).toBe(true);
    expect(normalizeSettings({ showFrontmatter: "yes" }).showFrontmatter).toBe(false);
  });
  it("accent, high contrast and text size are validated per field", () => {
    const d = DEFAULT_SETTINGS;
    expect([d.accent, d.highContrast, d.fontScale]).toEqual(["mono", false, 1]);
    expect(normalizeSettings({ accent: "rose" }).accent).toBe("rose");
    expect(normalizeSettings({ accent: "pink" }).accent).toBe("mono");
    expect(normalizeSettings({ accent: 3 }).accent).toBe("mono");
    expect(normalizeSettings({ accent: "mono" }).accent).toBe("mono");
    expect(normalizeSettings({ accent: "blue" }).accent).toBe("blue");
    expect(normalizeSettings({}).uiStyle).toBe("cubical");
    expect(normalizeSettings({ uiStyle: "cubical" }).uiStyle).toBe("cubical");
    expect(normalizeSettings({ uiStyle: "neon" }).uiStyle).toBe("cubical");
    expect(normalizeSettings({ highContrast: true }).highContrast).toBe(true);
    expect(normalizeSettings({ highContrast: "yes" }).highContrast).toBe(false);
    expect(normalizeSettings({ fontScale: 1.25 }).fontScale).toBe(1.25);
    expect(normalizeSettings({ fontScale: 0.8 }).fontScale).toBe(0.8);
    expect(normalizeSettings({ fontScale: 2 }).fontScale).toBe(2);
    for (const bad of [0.5, 3, NaN, Infinity, "1.5", null])
      expect(normalizeSettings({ fontScale: bad }).fontScale).toBe(1);
  });
  it("legacy theme id maps; prototype keys do not", () => {
    expect(normalizeSettings({ theme: "auto" }).theme).toBe("system");
    expect(normalizeSettings({ theme: "constructor" }).theme).toBe("system");
  });
  it("merge keeps unknown keys, null deletes, undefined skipped", () => {
    const out: unknown = JSON.parse(
      mergeIntoRawText('{"future":{"a":1},"lang":"en","theme":"dark"}', {
        lang: "ko",
        theme: null,
        x: undefined,
      }),
    );
    expect(out).toEqual({ future: { a: 1 }, lang: "ko" });
  });
});

describe("revision history settings", () => {
  it("is off by default and keeps only valid note ids", () => {
    expect(DEFAULT_SETTINGS.revisionHistory).toBe(false);
    expect(DEFAULT_SETTINGS.revisionNotes).toEqual([]);
    expect(normalizeSettings({ revisionHistory: "yes" }).revisionHistory).toBe(false);
    expect(normalizeSettings({ revisionHistory: true }).revisionHistory).toBe(true);
    expect(DEFAULT_SETTINGS.tamperEvidentHistory).toBe(false);
    expect(normalizeSettings({ tamperEvidentHistory: 1 }).tamperEvidentHistory).toBe(false);
    expect(normalizeSettings({ tamperEvidentHistory: true }).tamperEvidentHistory).toBe(true);
    expect(isProfileSettingField("tamperEvidentHistory")).toBe(true);
    const id = "01JEXAMPLE0000000000000000".slice(0, 26);
    const good = "01HZY3J5Q4X7M9N2P8R6S0T1V2";
    expect(
      normalizeSettings({ revisionNotes: [good.toLowerCase(), good, 3, "nope", id] }).revisionNotes,
    ).toEqual([good]);
    expect(normalizeSettings({ revisionNotes: "x" }).revisionNotes).toEqual([]);
  });
});

describe("dashboard settings", () => {
  it("defaults to off and no goal", () => {
    const s = normalizeSettings({});
    expect(s.dashboardOnStart).toBe(false);
    expect(s.dashboardWeeklyGoal).toBeNull();
  });
  it("normalizes each field on its own and keeps unknown keys on merge", () => {
    expect(normalizeSettings({ dashboardOnStart: true }).dashboardOnStart).toBe(true);
    expect(normalizeSettings({ dashboardOnStart: "yes" }).dashboardOnStart).toBe(false);
    expect(normalizeSettings({}).windowsShareNotes).toBe(false);
    expect(normalizeSettings({ windowsShareNotes: true }).windowsShareNotes).toBe(true);
    expect(normalizeSettings({ windowsShareNotes: 1 }).windowsShareNotes).toBe(false);
    expect(normalizeSettings({ dashboardWeeklyGoal: 5 }).dashboardWeeklyGoal).toBe(5);
    expect(normalizeSettings({ dashboardWeeklyGoal: 10_000 }).dashboardWeeklyGoal).toBe(10_000);
    for (const bad of [0, -1, 10_001, 2.5, NaN, Infinity, "5", true, [], {}]) {
      expect(normalizeSettings({ dashboardWeeklyGoal: bad }).dashboardWeeklyGoal).toBeNull();
    }
    expect(
      normalizeSettings({ dashboardWeeklyGoal: 0, dashboardOnStart: true }).dashboardOnStart,
    ).toBe(true);
    const merged: unknown = JSON.parse(
      mergeIntoRawText('{"x":1,"dashboardWeeklyGoal":3}', { dashboardOnStart: true }),
    );
    expect(merged).toEqual({ x: 1, dashboardWeeklyGoal: 3, dashboardOnStart: true });
  });
});

describe("discardUntouchedNewNotes", () => {
  it("pruneEmptyNotes is off by default and normalized on its own", () => {
    expect(normalizeSettings({}).pruneEmptyNotes).toBe(false);
    expect(normalizeSettings({ pruneEmptyNotes: true }).pruneEmptyNotes).toBe(true);
    expect(normalizeSettings({ pruneEmptyNotes: 1 }).pruneEmptyNotes).toBe(false);
  });
  it("is on by default and normalized on its own", () => {
    expect(normalizeSettings({}).discardUntouchedNewNotes).toBe(true);
    expect(normalizeSettings({ discardUntouchedNewNotes: false }).discardUntouchedNewNotes).toBe(
      false,
    );
    expect(normalizeSettings({ discardUntouchedNewNotes: "no" }).discardUntouchedNewNotes).toBe(
      true,
    );
  });
});

describe("settings split", () => {
  it("splits content settings from device settings and joins back to the same object", async () => {
    const { PROFILE_SETTING_FIELDS, splitSettings, joinSettings } = await import("./schema");
    const s = { ...normalizeSettings({}), futureKey: 1 } as Record<string, unknown>;
    const { device, profile } = splitSettings(s);
    expect(Object.keys(profile).sort()).toEqual([...PROFILE_SETTING_FIELDS].sort());
    expect(device.theme).toBe("system");
    expect(device.futureKey).toBe(1);
    expect(device.labels).toBeUndefined();
    expect(joinSettings(device, profile)).toEqual(s);
    expect(joinSettings({ labels: 1, theme: "dark" }, { theme: "x", noteSort: "title" })).toEqual({
      theme: "dark",
      noteSort: "title",
    });
  });
});

describe("share settings", () => {
  it("has no relay by default", () => {
    expect(DEFAULT_SETTINGS.share).toEqual({ relays: [], receive: false });
    expect(normalizeSettings({}).share.relays).toEqual([]);
  });

  it("keeps well-formed relays, drops junk and duplicates, and treats a missing flag as off", () => {
    const s = normalizeSettings({
      share: {
        relays: [
          { url: "wss://relay.example.com/", enabled: true },
          { url: "wss://relay.example.com/", enabled: false },
          { url: "https://not-a-relay.example", enabled: true },
          { url: "ws://localhost:8787" },
          { url: 7, enabled: true },
          null,
          { url: "x".repeat(600), enabled: true },
        ],
      },
    });
    expect(s.share.relays).toEqual([
      { url: "wss://relay.example.com/", enabled: true },
      { url: "ws://localhost:8787", enabled: false },
    ]);
  });

  it("keeps at most MAX_RELAYS and survives a non-object value", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      url: `wss://r${i}.example`,
      enabled: true,
    }));
    expect(normalizeSettings({ share: { relays: many } }).share.relays).toHaveLength(MAX_RELAYS);
    expect(normalizeSettings({ share: "nope" }).share).toEqual({ relays: [], receive: false });
  });

  it("keeps receiving off unless it is exactly true", () => {
    expect(normalizeSettings({ share: { receive: true } }).share.receive).toBe(true);
    for (const v of ["true", 1, null, undefined, {}])
      expect(normalizeSettings({ share: { receive: v } }).share.receive).toBe(false);
  });
});

describe("noteWindowMode", () => {
  it("defaults to several windows and keeps only known values", () => {
    expect(normalizeSettings({}).noteWindowMode).toBe("several");
    expect(normalizeSettings({ noteWindowMode: "reuse" }).noteWindowMode).toBe("reuse");
    expect(normalizeSettings({ noteWindowMode: "none" }).noteWindowMode).toBe("several");
  });
});
