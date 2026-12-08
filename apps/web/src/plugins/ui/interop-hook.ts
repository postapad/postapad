// What installed plugins contribute to File > Import from / Export to. The menu code asks here; this module only reads the
// running loader. Not wired into the menus yet: the submenu API lives on another branch. When it lands, register one
// command per entry of `pluginImporters()` / `pluginExporters()` under those submenus, re-register on `subscribeInterop`,
// and run them with `loader.runImporter(pluginId, id, files)` / `loader.runExporter(pluginId, id, notes)`.
import type { ExporterInfo, ImporterInfo } from "../loader";
import { getPluginRuntime } from "../runtime";

export const pluginImporters = (): readonly ImporterInfo[] =>
  getPluginRuntime()?.loader.listImporters() ?? [];

export const pluginExporters = (): readonly ExporterInfo[] =>
  getPluginRuntime()?.loader.listExporters() ?? [];

/** Calls `fn` when the set of importers or exporters may have changed. Returns an unsubscribe function. */
export function subscribeInterop(fn: () => void): () => void {
  return getPluginRuntime()?.loader.subscribe(fn) ?? (() => undefined);
}
