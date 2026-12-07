// What the page's in-memory localStorage holds when the demo starts: the settings of the scene and the board layout.
// This module runs before the app's own modules are loaded (boot.ts), so it imports nothing from them (not even core:
// that would move the app's own modules around in a normal build); the key names and the board format below are
// checked against the app's own by seed.test.ts.
import type { DemoParams } from "./flags";
import { sampleVault } from "./vault";

export const SETTINGS_KEY = "postapad:settings";
export const BOARD_LAYOUT_KEY = "postapad:board:layout";
export const BOARD_OPEN_KEY = "postapad:board:open";
export const BOARDS_VERSION = 3; // BOARDS_VERSION of board/boards.ts

export function initialLocalStorage(p: DemoParams): Record<string, string> {
  const settings = {
    lang: p.lang,
    theme: p.theme,
    uiStyle: p.style,
    cat: false,
    sidebarVisible: true,
    editorMode: "formatted",
    // A memory store keeps no vault files, so the label definitions live in the settings (as in session-only use).
    labels: sampleVault(p).labels,
  };
  const out: Record<string, string> = { [SETTINGS_KEY]: JSON.stringify(settings) };
  if (p.scene !== "empty") {
    const items: Record<string, { x: number; y: number; z: number }> = {};
    sampleVault(p).board.forEach(([id, x, y], i) => {
      items[id] = { x, y, z: i + 1 };
    });
    out[BOARD_LAYOUT_KEY] = JSON.stringify({
      v: BOARDS_VERSION,
      active: "b1",
      boards: [{ id: "b1", name: "", items, groups: {} }],
      trash: [],
    });
  }
  out[BOARD_OPEN_KEY] = "0";
  return out;
}
