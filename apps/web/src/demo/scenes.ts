// The opening states of the demo: what is on screen when the figure is ready. Each scene runs the app's own
// commands (the ones the menus run), so what the reader sees is the real thing, never a picture of it.
import { getCommand, runCommand } from "../commands/registry";
import { openNote } from "../notes/store";
import { setZoom } from "../board/store";
import { CARD_H, CARD_W, GAP } from "../board/layout";
import { waitForElement } from "./dom";
import type { SceneName } from "./flags";
import { sampleVault } from "./vault";
import { demoParams } from "./flags";

/** Runs a toggle command only when it is off, so a scene never closes what the app already opened. */
async function ensureOn(id: string): Promise<void> {
  const c = getCommand(id);
  if (c?.checked?.()) return;
  await runCommand(id);
}

const editorShown = (): Promise<Element> =>
  waitForElement('[data-testid="editor-pane"] .cm-content');

/**
 * Zooms the board out until every sticker of the sample board is inside the visible area (never in, never past the
 * board's smallest zoom). The frame of an inline figure is much smaller than a window, and a sticker cut by its edge
 * reads as a mistake. The area is measured once, when the board is on screen: no timer, no waiting.
 */
async function fitBoard(): Promise<void> {
  const canvas = (await waitForElement('[data-testid="board-canvas"]')) as HTMLElement;
  const { board } = sampleVault(demoParams());
  const w = Math.max(...board.map(([, x]) => x)) + CARD_W + GAP;
  const h = Math.max(...board.map(([, , y]) => y)) + CARD_H + GAP;
  const fit = Math.min(1, canvas.clientWidth / w, canvas.clientHeight / h);
  // Rounded down to a whole percent, so a rounding step never pushes a sticker over the edge.
  if (fit > 0) setZoom(Math.floor(fit * 100) / 100);
}

type Open = () => Promise<void>;

const SCENES_OPEN: Record<SceneName, Open> = {
  empty: async () => {
    await waitForElement('[data-testid="sidebar"]');
  },
  editor: async () => {
    await ensureOn("view.formatted");
    await editorShown();
  },
  palette: async () => {
    await editorShown();
    await runCommand("view.commandPalette");
    await waitForElement('[data-testid="command-palette"] input');
  },
  panels: async () => {
    await editorShown();
    await ensureOn("view.toggleBacklinks");
    await ensureOn("view.outline");
    await ensureOn("view.toggleProperties");
    await waitForElement('[data-testid="backlinks-panel"]');
  },
  board: async () => {
    await ensureOn("view.toggleBoard");
    await waitForElement('[data-testid="board-card"]');
    await fitBoard();
  },
  dates: async () => {
    await editorShown();
    await runCommand("date.setNoteDue");
    await waitForElement('[data-testid="date-picker"]');
  },
  labels: async () => {
    await editorShown();
    await runCommand("label.manage");
    await waitForElement('[data-testid="labels-dialog"]');
  },
  search: async () => {
    await editorShown();
    const toggle = (await waitForElement('[data-testid="search-help-toggle"]')) as HTMLElement;
    if (toggle.getAttribute("aria-expanded") !== "true") toggle.click();
    await waitForElement('[data-testid="search-help-toggle"][aria-expanded="true"]');
  },
  settings: async () => {
    await editorShown();
    await runCommand("app.settings");
    await waitForElement('[data-testid="settings-dialog"][open]');
  },
  dashboard: async () => {
    await runCommand("view.dashboard");
    await waitForElement('[data-testid="dashboard"]');
  },
};

/** Opens the note the scene starts from (the notes are loaded), then the scene itself. */
export async function openScene(): Promise<void> {
  const { scene } = demoParams();
  const vault = sampleVault(demoParams());
  if (scene !== "empty") await openNote(scene === "panels" ? vault.panelsId : vault.welcomeId);
  await SCENES_OPEN[scene]();
}
