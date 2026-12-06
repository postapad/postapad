import { describe, expect, it } from "vitest";
import { describeRelease, formatBytes, scheduleText, shellModel, webModel } from "./rows";
import { NO_META, type UpdateState } from "./state";

const base: UpdateState = {
  phase: "current",
  current: "0.26.0",
  next: "",
  notes: [],
  currentMeta: { commit: "2a599329999999999999999999999999999999ab", built: "", size: 14_800_000 },
  nextMeta: NO_META,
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
