// The editor mode setting. It is stored in the `editorMode` settings key. The shared settings schema lists
// "markdown" and "formatted" only; "full" is stored in the same key and read here (a reader that knows only the
// schema falls back to its default for it, Formatted).
import { getRawSetting, getSettings, setSettings } from "../settings/store";
import type { EditorMode } from "./adapter";

export function getEditorMode(): EditorMode {
  return getRawSetting("editorMode") === "full" ? "full" : getSettings().editorMode;
}

/** Store the mode (no write when it is already the stored one). */
export function saveEditorMode(mode: EditorMode): void {
  if (getEditorMode() !== mode) setSettings({ editorMode: mode });
}
