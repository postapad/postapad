import { afterEach, describe, expect, it, vi } from "vitest";
import {
  describeRelease,
  formatBytes,
  scheduleText,
  shellModel,
  webBadgeText,
  webModel,
} from "./rows";
import { NO_META, rememberRollbackDismissed, type UpdateState } from "./state";

afterEach(() => vi.unstubAllGlobals());

const base: UpdateState = {
  phase: "current",
  current: "0.26.0",
  next: "",
  notes: [],
  currentMeta: { commit: "2a599329999999999999999999999999999999ab", built: "", size: 14_800_000 },
  nextMeta: NO_META,
  currentPackages: null,
  nextPackages: null,
  progress: null,
  downloadFailed: false,
  lastChecked: null,
  dialogOpen: true,
  shell: null,
};

const ids = (s: UpdateState) => webModel(s).rows.map((r) => r.id);
const val = (s: UpdateState, id: string) => webModel(s).rows.find((r) => r.id === id)?.value;
const ALL = ["current", "latest", "status", "size", "after", "download", "progress"];

describe("update dialog rows", () => {
  it("up to date: every row is present, latest is 'Same as current', nothing to download", () => {
    const m = webModel(base);
    expect(ids(base)).toEqual(ALL);
    expect(m.status.tone).toBe("ok");
    expect(m.status.text).toBe("You are on the latest version (0.26.0 · 2a59932)");
    expect(m.pill).toEqual({ tone: "ok", text: "Up to date" });
    expect(val(base, "current")).toBe("0.26.0 · 2a59932");
    expect(val(base, "latest")).toBe("Same as current");
    expect(val(base, "size")).toBe("14.1 MB");
    expect(val(base, "after")).toBe("14.1 MB");
    expect(val(base, "download")).toBe("0 B");
    expect(val(base, "progress")).toBe("100% Nothing to download");
    expect(m.percent).toBe(100);
  });

  const found: UpdateState = {
    ...base,
    phase: "available",
    next: "0.27.0",
    nextMeta: { commit: "abcdef0123", built: "", size: 15_000_000 },
  };

  it("update found: same rows, with the new release and its sizes, nothing downloaded yet", () => {
    const m = webModel(found);
    expect(ids(found)).toEqual(ALL);
    expect(m.pill).toEqual({ tone: "info", text: "Update available" });
    expect(m.status.text).toBe("A new version is available: 0.27.0 · abcdef0");
    expect(val(found, "latest")).toBe("0.27.0 · abcdef0");
    expect(val(found, "after")).toBe("14.3 MB");
    expect(val(found, "download")).toBe("14.3 MB");
    expect(val(found, "progress")).toBe("0% Not downloaded yet");
    expect(m.percent).toBe(0);
  });

  it("a stopped download says so and offers to continue", () => {
    const s: UpdateState = { ...found, downloadFailed: true };
    const m = webModel(s);
    expect(m.status.tone).toBe("error");
    expect(m.status.text).toContain("press Download again");
    expect(val(s, "progress")).toBe("0% Stopped; press Download to continue");
  });

  it("downloaded: a full bar, ready to reload", () => {
    const s: UpdateState = { ...found, phase: "ready", progress: 100 };
    const m = webModel(s);
    expect(m.pill).toEqual({ tone: "info", text: "Downloaded" });
    expect(m.status.text).toBe("A new version is ready: 0.27.0 · abcdef0");
    expect(val(s, "progress")).toBe("100% Downloaded, ready to reload");
    expect(m.percent).toBe(100);
  });

  it("error: same rows, error pill and a red line, nothing to download", () => {
    const s: UpdateState = { ...base, phase: "error" };
    const m = webModel(s);
    expect(ids(s)).toEqual(ALL);
    expect(m.pill).toEqual({ tone: "error", text: "Error" });
    expect(m.status.tone).toBe("error");
    expect(val(s, "latest")).toBe("—");
    expect(val(s, "download")).toBe("—");
    expect(val(s, "progress")).toBe("—");
  });

  it("downloading shows the worker's progress; indeterminate until the first report", () => {
    const m = webModel({ ...found, phase: "downloading" });
    expect(m.pill.text).toBe("Downloading");
    expect(m.percent).toBeNull();
    const s: UpdateState = { ...found, phase: "downloading", progress: 42 };
    expect(webModel(s).percent).toBe(42);
    expect(val(s, "progress")).toBe("42% Downloading the new version…");
    expect(val(s, "latest")).toBe("0.27.0 · abcdef0");
  });

  it("desktop app: the web card shows what runs and that it comes with the installer", () => {
    const s: UpdateState = {
      ...base,
      phase: "idle",
      shell: { phase: "idle", current: "0.3.0", next: "", notes: "" },
    };
    const m = webModel(s);
    expect(ids(s)).toEqual(["current", "status", "size"]);
    expect(val(s, "current")).toBe("0.26.0 · 2a59932");
    expect(val(s, "size")).toBe("14.1 MB");
    expect(m.pill).toEqual({ tone: "muted", text: "Updated with the app" });
    expect(m.status.text).toContain("installer section below");
    expect(m.status.text).not.toContain("not available");
  });

  it("formats sizes and builds", () => {
    expect(formatBytes(null)).toBe("—");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2 KB");
    expect(describeRelease("1.0.0", { commit: "", built: "2026-12-02T15:10:00", size: null })).toBe(
      "1.0.0 · 2026-12-02 15:10",
    );
  });

  it("shell card: installed, latest, status", () => {
    const cur = shellModel({ phase: "current", current: "0.3.0", next: "", notes: "" });
    expect(cur.rows.map((r) => r.value)).toEqual(["0.3.0", "Same as current", "Up to date"]);
    const upd = shellModel({ phase: "available", current: "0.3.0", next: "0.4.0", notes: "" });
    expect(upd.rows.map((r) => r.value)).toEqual(["0.3.0", "0.4.0", "Update available"]);
    expect(shellModel({ phase: "error", current: "0.3.0", next: "", notes: "" }).pill.text).toBe(
      "Error",
    );
  });

  it("states the real check interval", () => {
    expect(scheduleText()).toBe("Checks automatically at app start and every hour.");
  });
});

describe("desktop web layer rows", () => {
  const running = { id: null, version: "1.0.0", source: "embedded" as const };
  const desk = (webLayer: UpdateState["webLayer"]): UpdateState => ({
    ...base,
    shell: { phase: "idle", current: "0.3.0", next: "", notes: "" },
    webLayer,
  });
  const model = (w: UpdateState["webLayer"]) => webModel(desk(w));

  it("idle and none: up to date, no web buttons", () => {
    for (const state of ["idle", "none"] as const) {
      const m = model({ state, running });
      expect(m.pill.text).toBe("Up to date");
      expect(m.actions).toEqual([]);
    }
    expect(model({ state: "idle", running }).rows[0]?.value).toContain("built into the installer");
  });

  it("disabled (no embedded keys): shown as not available, not as an error", () => {
    const m = model({ state: "disabled", running });
    expect(m.pill).toEqual({ tone: "muted", text: "Not available" });
    expect(m.status.tone).toBe("muted");
    expect(m.actions).toEqual([]);
  });

  it("available: sizes, file count, Download", () => {
    const m = model({
      state: "available",
      running,
      version: "1.1.0",
      built: "",
      commit: "abcdef0123",
      notes: [{ version: "1.1.0", en: "a", ko: "b" }],
      downloadBytes: 2048,
      downloadFiles: 2,
      totalBytes: 4096,
    });
    expect(m.actions).toEqual(["download"]);
    expect(m.rows.find((r) => r.id === "download")?.value).toBe("2 KB · 2 files");
    expect(m.rows.find((r) => r.id === "after")?.value).toBe("4 KB");
    expect(m.notes).toHaveLength(1);
    expect(webBadgeText({ state: "needs-shell", running, version: "2", minShell: 9 })).toBe(
      "Update available",
    );
  });

  it("downloading, ready, applying and error", () => {
    const d = model({
      state: "downloading",
      running,
      version: "1.1.0",
      doneBytes: 50,
      totalBytes: 200,
    });
    expect(d.percent).toBe(25);
    expect(d.actions).toEqual(["cancel"]);
    expect(model({ state: "ready", running, version: "1.1.0" }).actions).toEqual(["reload"]);
    const a = model({ state: "applying", running, version: "1.1.0", waiting: 2 });
    expect(a.status.text).toBe("Saving notes in 2 windows…");
    expect(a.actions).toEqual(["reloadAnyway"]);
    expect(model({ state: "applying", running, version: "1.1.0", waiting: 0 }).actions).toEqual([]);
    const e = model({ state: "error", running, code: "bad-signature" });
    expect(e.status.text).toContain("not signed by Postapad");
    expect(e.actions).toEqual(["retry"]);
  });

  it("roll-back notice is shown once, until dismissed", () => {
    const w = { state: "none" as const, running, rolledBack: { from: "2.0.0", to: "1.0.0" } };
    const first = webModel(desk(w));
    expect(first.banner).toContain("Version 2.0.0 did not start");
    expect(first.actions).toEqual(["dismissRollback"]);
    expect(webModel({ ...desk(w), rollbackSeen: "2.0.0>1.0.0" }).banner).toBeUndefined();
  });

  it("roll-back notice stays dismissed in later windows of the session, per rolled-back version", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
    const w = { state: "none" as const, running, rolledBack: { from: "2.0.0", to: "1.0.0" } };
    expect(webModel(desk(w)).banner).toBeDefined();
    rememberRollbackDismissed("2.0.0");
    expect([...store.keys()]).toEqual(["postapad:update-rollback-dismissed:2.0.0"]);
    const later = webModel(desk(w)); // a fresh window: no in-memory rollbackSeen
    expect(later.banner).toBeUndefined();
    expect(later.actions).toEqual([]);
    const other = { ...w, rolledBack: { from: "2.1.0", to: "1.0.0" } };
    expect(webModel(desk(other)).banner).toBeDefined();
  });

  it("badge text follows the state", () => {
    expect(
      webBadgeText({ state: "downloading", running, version: "1", doneBytes: 1, totalBytes: 4 }),
    ).toBe("Updating 25%");
    expect(webBadgeText({ state: "ready", running, version: "1" })).toBe("Reload to update");
    expect(webBadgeText({ state: "none", running })).toBeNull();
    expect(webBadgeText(null)).toBeNull();
  });
});
