import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  importers: [] as unknown[],
  exporters: [] as unknown[],
  listeners: new Set<() => void>(),
  saved: [] as { name: string; bytes: Uint8Array; type: string }[],
  canWrite: true,
  notes: [] as { id: string; text: string; group: string; modifiedAt: number }[],
  picked: [] as unknown[],
  open: null as string | null,
  entries: [] as {
    id: string;
    title: string;
    untitled: boolean;
    group: string;
    trashedAt: number | null;
  }[],
  collected: [] as (ReadonlySet<string> | undefined)[],
}));

vi.mock("../plugins/ui/interop-hook", () => ({
  pluginImporters: () => h.importers,
  pluginExporters: () => h.exporters,
  subscribeInterop: (fn: () => void) => {
    h.listeners.add(fn);
    return () => h.listeners.delete(fn);
  },
}));
vi.mock("../plugins/runtime", () => ({ getPluginRuntime: () => null }));
vi.mock("../notes/store", () => ({
  canWrite: () => h.canWrite,
  getBackend: () => ({}),
  getNotesState: () => ({ ready: true }),
  selectedId: () => h.open,
  allEntries: () => h.entries,
}));
vi.mock("./actions", () => ({
  collectExport: (_b: unknown, only?: ReadonlySet<string>) => {
    h.collected.push(only);
    return Promise.resolve({
      notes: h.notes.filter((n) => !only || only.has(n.id)),
      blobs: [],
    });
  },
}));
vi.mock("./download", () => ({
  saveBytes: (name: string, bytes: Uint8Array, type: string) => {
    h.saved.push({ name, bytes, type });
    return Promise.resolve(true);
  },
}));
vi.mock("./state", async (orig) => ({
  ...(await orig<typeof import("./state")>()),
  openPluginImportPicker: (info: unknown) => h.picked.push(info),
}));

import { listCommands } from "../commands/registry";
import { getIoState, setIoState } from "./state";
import { readZip } from "@postapad/core";
import {
  acceptForPlugin,
  askExportNotes,
  exportPayloadBytes,
  PLUGIN_EXPORT_LIMIT,
  runPluginExport,
  runPluginImport,
  safeExportPath,
  watchPluginInterop,
} from "./plugin-interop";

const imp = { pluginId: "p.one", id: "csv", title: "CSV table", extensions: [".csv", ".tsv"] };
const exp = { pluginId: "p.one", id: "html", title: "Web page", extension: ".html" };
const NOTE = "01JF8Z6Q3W5X7Y9A1B2C3D4E5F";

beforeEach(() => {
  vi.stubGlobal("window", { addEventListener: vi.fn(), removeEventListener: vi.fn() });
  h.importers = [];
  h.exporters = [];
  h.listeners.clear();
  h.saved.length = 0;
  h.picked.length = 0;
  h.canWrite = true;
  h.open = null;
  h.entries = [];
  h.collected.length = 0;
  h.notes = [{ id: NOTE, text: `---\nid: ${NOTE}\n---\n# Plan\n`, group: "", modifiedAt: 1 }];
  setIoState({ error: null, report: null, progress: null, summary: null });
});

const pluginCommandIds = (): string[] =>
  listCommands()
    .map((c) => c.id)
    .filter((id) => id.includes(".plugin."));

describe("watchPluginInterop", () => {
  it("adds one command per plugin importer and exporter to the submenus and follows changes", () => {
    h.importers = [imp];
    h.exporters = [exp];
    const stop = watchPluginInterop();
    expect(pluginCommandIds().sort()).toEqual([
      "file.export.plugin.p.one.html",
      "file.import.plugin.p.one.csv",
    ]);
    h.importers = [];
    h.listeners.forEach((fn) => fn());
    expect(pluginCommandIds()).toEqual(["file.export.plugin.p.one.html"]);
    stop();
    expect(pluginCommandIds()).toEqual([]);
  });

  it("opens the file picker for an importer and disables it when notes cannot be changed", () => {
    h.importers = [imp];
    const stop = watchPluginInterop();
    const c = listCommands().find((x) => x.id === "file.import.plugin.p.one.csv")!;
    expect(c.title()).toBe("CSV table…");
    expect(c.enabled?.()).toBe(true);
    void c.run();
    expect(h.picked).toEqual([imp]);
    h.canWrite = false;
    expect(c.enabled?.()).toBe(false);
    stop();
  });
});

describe("acceptForPlugin", () => {
  it("lists the importer's extensions for the file picker", () => {
    expect(acceptForPlugin(imp)).toBe(".csv,.tsv");
  });
});

describe("runPluginImport", () => {
  const file = (name: string, text: string): File => new File([text], name);

  it("runs the importer on the picked files and shows a report that can be undone", async () => {
    const runImporter = vi.fn(() =>
      Promise.resolve({ group: "Imported from X 2026-12-08", ids: ["a", "b"] }),
    );
    await runPluginImport(imp, [file("a.csv", "x,y"), file("b.csv", "1,2")], {
      runImporter,
      runExporter: vi.fn(),
    });
    const [pluginId, importerId, files] = runImporter.mock.calls[0] as unknown as [
      string,
      string,
      { name: string; bytes: Uint8Array }[],
    ];
    expect([pluginId, importerId, files.map((f) => f.name)]).toEqual([
      "p.one",
      "csv",
      ["a.csv", "b.csv"],
    ]);
    expect(new TextDecoder().decode(files[0]!.bytes)).toBe("x,y");
    const r = getIoState().report!;
    expect(r).toMatchObject({
      kind: "import",
      app: "CSV table",
      group: "Imported from X 2026-12-08",
      stored: 2,
      undone: false,
    });
    expect(getIoState().progress).toBeNull();
  });

  it("says so, and runs nothing, when notes cannot be changed here", async () => {
    h.canWrite = false;
    const runImporter = vi.fn();
    await runPluginImport(imp, [file("a.csv", "x")], { runImporter, runExporter: vi.fn() });
    expect(runImporter).not.toHaveBeenCalled();
    expect(getIoState().error).not.toBeNull();
  });

  it("shows an error when the plugin fails and clears the progress", async () => {
    const runImporter = vi.fn(() => Promise.reject(new Error("boom")));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await runPluginImport(imp, [file("a.csv", "x")], { runImporter, runExporter: vi.fn() });
    expect(getIoState().error).not.toBeNull();
    expect(getIoState().report).toBeNull();
    expect(getIoState().progress).toBeNull();
  });
});

describe("runPluginExport", () => {
  const pick = () => Promise.resolve([NOTE]);

  it("sends the notes to the plugin and saves a single file as it is", async () => {
    const runExporter = vi.fn(() =>
      Promise.resolve([{ name: "out/page.html", bytes: new TextEncoder().encode("<p>") }]),
    );
    expect(await runPluginExport(exp, { runImporter: vi.fn(), runExporter }, pick)).toBe(1);
    expect(runExporter).toHaveBeenCalledWith("p.one", "html", [
      { id: NOTE, title: "Plan", text: h.notes[0]!.text },
    ]);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0]!.name).toBe("page.html");
    expect(getIoState().report).toMatchObject({
      kind: "export",
      app: "Web page",
      stored: 1,
      fileName: "page.html",
    });
  });

  it("zips several files and drops path tricks", async () => {
    const enc = new TextEncoder();
    const runExporter = vi.fn(() =>
      Promise.resolve([
        { name: "../evil.txt", bytes: enc.encode("1") },
        { name: "dir\\b.txt", bytes: enc.encode("2") },
      ]),
    );
    await runPluginExport(exp, { runImporter: vi.fn(), runExporter }, pick);
    expect(h.saved[0]!.type).toBe("application/zip");
    expect(readZip(h.saved[0]!.bytes).map((e) => e.name)).toEqual(["evil.txt", "dir/b.txt"]);
  });

  it("reports an empty pick and a plugin failure without saving anything", async () => {
    h.notes = [];
    expect(await runPluginExport(exp, { runImporter: vi.fn(), runExporter: vi.fn() }, pick)).toBe(
      0,
    );
    expect(getIoState().error).not.toBeNull();
    h.notes = [{ id: NOTE, text: "x", group: "", modifiedAt: 1 }];
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failing = vi.fn(() => Promise.reject(new Error("boom")));
    expect(await runPluginExport(exp, { runImporter: vi.fn(), runExporter: failing }, pick)).toBe(
      0,
    );
    expect(h.saved).toEqual([]);
  });
});

describe("runPluginExport: which notes the plugin gets", () => {
  const loader = (runExporter: ReturnType<typeof vi.fn>) =>
    ({ runImporter: vi.fn(), runExporter }) as unknown as Parameters<typeof runPluginExport>[1];

  it("sends nothing when the user cancels or chooses no note", async () => {
    const runExporter = vi.fn();
    expect(await runPluginExport(exp, loader(runExporter), () => Promise.resolve(null))).toBe(0);
    expect(await runPluginExport(exp, loader(runExporter), () => Promise.resolve([]))).toBe(0);
    expect(runExporter).not.toHaveBeenCalled();
    expect(h.collected).toEqual([]); // not even read
  });

  it("reads and sends only the chosen notes", async () => {
    const other = "01JF8Z6Q3W5X7Y9A1B2C3D4E60";
    const text = ["---", `id: ${other}`, "---", "# Other", ""].join("\n");
    h.notes.push({ id: other, text, group: "", modifiedAt: 2 });
    const runExporter = vi.fn(() =>
      Promise.resolve([{ name: "a.html", bytes: new TextEncoder().encode("x") }]),
    );
    await runPluginExport(exp, loader(runExporter), () => Promise.resolve([other]));
    expect([...h.collected[0]!]).toEqual([other]);
    const sent = (runExporter.mock.calls[0] as unknown as [string, string, { id: string }[]])[2];
    expect(sent.map((n) => n.id)).toEqual([other]);
  });

  it("refuses a pick over the message cap with a clear message and sends nothing", async () => {
    h.notes = [{ id: NOTE, text: "x".repeat(PLUGIN_EXPORT_LIMIT), group: "", modifiedAt: 1 }];
    const runExporter = vi.fn();
    expect(await runPluginExport(exp, loader(runExporter), () => Promise.resolve([NOTE]))).toBe(0);
    expect(runExporter).not.toHaveBeenCalled();
    expect(getIoState().error).toMatch(/too large/i);
  });

  it("counts bytes, not characters", () => {
    expect(exportPayloadBytes([{ title: "", text: "가" }])).toBe(3 + 128);
  });
});

describe("askExportNotes", () => {
  const entry = (id: string, title: string, trashedAt: number | null = null) => ({
    id,
    title,
    untitled: false,
    group: "",
    trashedAt,
  });

  it("lists the notes outside the trash with the open note preselected, and resolves with the choice", async () => {
    h.entries = [entry("b", "Beta"), entry("a", "Alpha"), entry("t", "Gone", 5)];
    h.open = "b";
    const answer = askExportNotes(exp);
    const c = getIoState().exportChoice!;
    expect(c.notes.map((n) => n.id)).toEqual(["a", "b"]);
    expect(c.selected).toEqual(["b"]);
    c.resolve(["a"]);
    expect(await answer).toEqual(["a"]);
    expect(getIoState().exportChoice).toBeNull();
  });

  it("resolves null on cancel and preselects nothing when the open note is in the trash", async () => {
    h.entries = [entry("a", "Alpha"), entry("t", "Gone", 5)];
    h.open = "t";
    const answer = askExportNotes(exp);
    expect(getIoState().exportChoice!.selected).toEqual([]);
    getIoState().exportChoice!.resolve(null);
    expect(await answer).toBeNull();
  });

  it("has nothing to ask when there are no notes", async () => {
    h.entries = [];
    expect(await askExportNotes(exp)).toEqual([]);
    expect(getIoState().exportChoice).toBeNull();
  });
});

describe("safeExportPath", () => {
  it("keeps plain relative paths only", () => {
    expect(safeExportPath("a/b.txt")).toBe("a/b.txt");
    expect(safeExportPath("/abs/../x\\y.txt")).toBe("abs/x/y.txt");
    expect(safeExportPath("..")).toBe("");
  });
});

describe("safeExportPath, hostile names", () => {
  it("drops drive letters and control characters", () => {
    expect(safeExportPath("C:\\Windows\\x.txt")).toBe("Windows/x.txt");
    expect(safeExportPath("a/D:b/c\u0000.txt")).toBe("a/b/c.txt");
    expect(safeExportPath("a\u0001/\u007f/b")).toBe("a/b");
  });
});
