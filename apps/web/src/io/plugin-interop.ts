// Importers and exporters that installed plugins contribute, in the same File > Import from / Export to submenus and
// the same report (and undo) as the built-in converters. A plugin importer runs in the plugin's sandbox and its notes
// land in a new group through the loader; an exporter gets the notes and returns the files to save.
import { displayTitle, mimeForName, parseNote, writeZip } from "@postapad/core";
import { MAX_MESSAGE_BYTES } from "@postapad/plugin-api";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { t } from "../i18n";
import { allEntries, canWrite, getBackend, getNotesState, selectedId } from "../notes/store";
import type { ExporterInfo, ImporterInfo, PluginLoader } from "../plugins/loader";
import { getPluginRuntime } from "../plugins/runtime";
import { pluginExporters, pluginImporters, subscribeInterop } from "../plugins/ui/interop-hook";
import { collectExport } from "./actions";
import { saveBytes } from "./download";
import { exportArchiveName } from "./exportPlan";
import type { InteropReport } from "./interop";
import { openPluginImportPicker, setIoState } from "./state";
import { MAX_ARCHIVE_BYTES } from "./zipRead";

type Loader = Pick<PluginLoader, "runImporter" | "runExporter">;

const loaderNow = (): Loader | null => getPluginRuntime()?.loader ?? null;

const emptyReport = (kind: "import" | "export", app: string): InteropReport => ({
  kind,
  app,
  group: "",
  stored: 0,
  keptBoth: 0,
  skippedConflicts: 0,
  trashed: 0,
  updated: 0,
  attachments: 0,
  attachmentsNotStored: 0,
  failed: [],
  lossy: {},
  skippedFiles: [],
  fields: [],
  fileName: "",
  undone: false,
});

/** Picks files for a plugin importer, then runs it. */
export const openPluginImport = (info: ImporterInfo): void => openPluginImportPicker(info);

/** `accept` value of the file picker for a plugin importer. */
export const acceptForPlugin = (info: ImporterInfo): string => info.extensions.join(",");

/** Reads the picked files, runs the plugin importer and shows the report (undo moves the new group to the trash). */
export async function runPluginImport(
  info: ImporterInfo,
  files: readonly File[],
  loader: Loader | null = loaderNow(),
): Promise<void> {
  if (files.length === 0) return;
  if (!canWrite()) {
    setIoState({
      summary: null,
      error: t("io.error.readOnly", "Notes cannot be changed in this tab right now."),
    });
    return;
  }
  if (!loader) {
    setIoState({ error: t("io.error.import", "Import failed.") });
    return;
  }
  setIoState({
    summary: null,
    error: null,
    report: null,
    progress: { done: 0, total: files.length },
  });
  const guard = (e: BeforeUnloadEvent) => e.preventDefault();
  window.addEventListener("beforeunload", guard);
  try {
    let left = MAX_ARCHIVE_BYTES;
    const read: { name: string; bytes: Uint8Array }[] = [];
    for (const f of files) {
      left -= f.size;
      if (left < 0) {
        setIoState({
          error: t("io.interop.error.large", "This archive is too large to import here."),
        });
        return;
      }
      read.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
    }
    const { group, ids } = await loader.runImporter(info.pluginId, info.id, read);
    setIoState({ report: { ...emptyReport("import", info.title), group, stored: ids.length } });
  } catch (err) {
    console.warn("plugin import failed", err);
    setIoState({ error: t("io.error.import", "Import failed.") });
  } finally {
    window.removeEventListener("beforeunload", guard);
    setIoState({ progress: null });
  }
}

/**
 * A path the plugin returned, made safe to save: no empty, `.` or `..` parts, no backslashes, no drive letter
 * (`C:`) in front of a part and no control characters.
 */
export function safeExportPath(name: string): string {
  return name
    .replace(/\p{Cc}/gu, "")
    .split(/[\\/]+/u)
    .map((s) => s.replace(/^[A-Za-z]:/u, ""))
    .filter((s) => s !== "" && s !== "." && s !== "..")
    .join("/");
}

/** The most note text one plugin call carries: a message to a plugin is capped (a little is kept for the envelope). */
export const PLUGIN_EXPORT_LIMIT = MAX_MESSAGE_BYTES - 256 * 1024;

/** Bytes the notes take in the message to the plugin (text and title, UTF-8, plus a small allowance per note). */
export function exportPayloadBytes(notes: readonly { title: string; text: string }[]): number {
  const enc = new TextEncoder();
  let n = 0;
  for (const x of notes) n += enc.encode(x.text).length + enc.encode(x.title).length + 128;
  return n;
}

/**
 * Asks the user which notes a plugin exporter may receive: the dialog lists the notes outside the trash, with the open
 * note preselected. Resolves with the chosen ids, or null when the user cancels. The plugin gets nothing else.
 */
export function askExportNotes(info: ExporterInfo): Promise<string[] | null> {
  const open = selectedId();
  const notes = allEntries()
    .filter((e) => e.trashedAt === null)
    .map((e) => ({
      id: e.id,
      title: e.untitled ? t("sidebar.untitled", "Untitled") : e.title,
      group: e.group,
    }))
    .sort((a, b) => a.group.localeCompare(b.group) || a.title.localeCompare(b.title));
  if (notes.length === 0) return Promise.resolve([]);
  return new Promise((resolve) => {
    setIoState({
      exportChoice: {
        exporter: info.title,
        plugin: info.pluginId,
        notes,
        selected: open !== null && notes.some((n) => n.id === open) ? [open] : [],
        resolve: (ids) => {
          setIoState({ exportChoice: null });
          resolve(ids);
        },
      },
    });
  });
}

/**
 * Runs a plugin exporter on the notes the user chose, saves what it returns and shows the report. Nothing is sent to
 * the plugin until the user has picked notes; a pick that does not fit one plugin call is refused with a message.
 */
export async function runPluginExport(
  info: ExporterInfo,
  loader: Loader | null = loaderNow(),
  choose: (info: ExporterInfo) => Promise<string[] | null> = askExportNotes,
): Promise<number> {
  if (!loader) {
    setIoState({ error: t("io.error.export", "Export failed.") });
    return 0;
  }
  const ids = await choose(info);
  if (ids === null) return 0; // cancelled
  if (ids.length === 0) {
    setIoState({ error: t("io.interop.error.empty", "There are no notes to export.") });
    return 0;
  }
  const { notes, blobs } = await collectExport(getBackend(), new Set(ids));
  if (notes.length === 0) {
    setIoState({ error: t("io.interop.error.empty", "There are no notes to export.") });
    return 0;
  }
  const payload = notes.map((n) => ({
    id: n.id,
    title: displayTitle(parseNote(n.text)),
    text: n.text,
  }));
  if (exportPayloadBytes(payload) > PLUGIN_EXPORT_LIMIT) {
    setIoState({
      error: t(
        "io.interop.error.pluginTooLarge",
        "These notes are too large to hand to a plugin in one go (about 4 MB of text). Choose fewer notes and export again.",
      ),
    });
    return 0;
  }
  try {
    const files = (await loader.runExporter(info.pluginId, info.id, payload))
      .map((f) => ({ name: safeExportPath(f.name), bytes: f.bytes }))
      .filter((f) => f.name !== "");
    if (files.length === 0) {
      setIoState({ error: t("io.error.export", "Export failed.") });
      return 0;
    }
    const now = new Date();
    let fileName: string;
    if (files.length === 1) {
      const f = files[0]!;
      fileName = f.name.split("/").pop()!;
      await saveBytes(fileName, f.bytes, mimeForName(fileName));
    } else {
      fileName = exportArchiveName(now, null);
      await saveBytes(
        fileName,
        writeZip(
          files.map((f) => ({ name: f.name, data: f.bytes })),
          now,
        ),
        "application/zip",
      );
    }
    setIoState({
      report: {
        ...emptyReport("export", info.title),
        stored: notes.length,
        attachments: blobs.length,
        fileName,
      },
    });
    return notes.length;
  } catch (err) {
    console.warn("plugin export failed", err);
    setIoState({ error: t("io.error.export", "Export failed.") });
    return 0;
  }
}

/**
 * Keeps one command per plugin importer and exporter in the Import from / Export to submenus, following the loader
 * as plugins are turned on and off. Returns a function that removes them again and stops following.
 */
export function watchPluginInterop(): () => void {
  let off: (() => void)[] = [];
  const clear = (): void => {
    off.forEach((fn) => fn());
    off = [];
  };
  const sync = (): void => {
    clear();
    const imports = pluginImporters();
    const exports = pluginExporters();
    const importIds: string[] = [];
    const exportIds: string[] = [];
    for (const i of imports) {
      const id = `file.import.plugin.${i.pluginId}.${i.id}`;
      importIds.push(id);
      off.push(
        registerCommand({
          id,
          title: () => `${i.title}…`,
          run: () => openPluginImport(i),
          enabled: canWrite,
        }),
      );
    }
    for (const e of exports) {
      const id = `file.export.plugin.${e.pluginId}.${e.id}`;
      exportIds.push(id);
      off.push(
        registerCommand({
          id,
          title: () => e.title,
          run: () =>
            void runPluginExport(e).catch(() =>
              setIoState({ error: t("io.error.export", "Export failed.") }),
            ),
          enabled: () => getNotesState().ready,
        }),
      );
    }
    if (importIds.length) off.push(registerMenuItems("submenu:import", ["-", ...importIds]));
    if (exportIds.length) off.push(registerMenuItems("submenu:export", exportIds));
  };
  const unsubscribe = subscribeInterop(sync);
  sync();
  return () => {
    unsubscribe();
    clear();
  };
}
