// Where the AI panel is drawn: under the editor, in a column at the right of the main window, or in a window of its
// own. Pure (unit-tested): the settings say where the user put it; this decides what the main window shows now.
import {
  AI_PANEL_WIDTH,
  clampAiPanelWidth,
  type AiPanelDock,
  type AiPanelPosition,
  type Settings,
} from "@postapad/core";

export type AiPanelPlacementSettings = Pick<
  Settings,
  "aiPanelPosition" | "aiPanelDock" | "aiPanelWidth"
>;

/** What the main window draws: the panel under the editor, in the right column, or nothing (its window shows it). */
export type MainPlace = "bottom" | "right" | "none";

/**
 * The place in the main window. A panel that belongs in its own window stays docked until that window is really open
 * (it took its lock); a narrow window has no room for a column, so the right column shows under the editor there.
 */
export function placeInMain(o: {
  position: AiPanelPosition;
  dock: AiPanelDock;
  narrow: boolean;
  windowOpen: boolean;
}): MainPlace {
  if (o.position === "window" && o.windowOpen) return "none";
  const at = o.position === "window" ? o.dock : o.position;
  return at === "right" && !o.narrow ? "right" : "bottom";
}

/** The settings change for "move the panel to `to`": a docked place is also remembered as the place to return to. */
export function moveTo(to: AiPanelPosition): Partial<AiPanelPlacementSettings> {
  return to === "window" ? { aiPanelPosition: "window" } : { aiPanelPosition: to, aiPanelDock: to };
}

/** The settings change once the panel's window is gone: back to where it was docked. Null when nothing changes. */
export function dockedAgain(s: AiPanelPlacementSettings): Partial<AiPanelPlacementSettings> | null {
  return s.aiPanelPosition === "window" ? { aiPanelPosition: s.aiPanelDock } : null;
}

/** The widest the column may be in a main area `available` px wide: half of it, within AI_PANEL_WIDTH. */
export const maxAiPanelWidth = (available: number): number =>
  Math.max(AI_PANEL_WIDTH.min, Math.min(AI_PANEL_WIDTH.max, Math.floor(available / 2)));

/** A width within the limits for a main area `available` px wide. */
export const fitAiPanelWidth = (w: number, available: number): number =>
  Math.min(maxAiPanelWidth(available), clampAiPanelWidth(w));

export const AI_PANEL_STEP = 16;

/**
 * The column width after a key on its splitter (the splitter is on the column's left edge, so ArrowLeft widens it),
 * or null for a key that does not resize.
 */
export function widthAfterKey(key: string, w: number, available: number): number | null {
  const next =
    key === "ArrowLeft"
      ? w + AI_PANEL_STEP
      : key === "ArrowRight"
        ? w - AI_PANEL_STEP
        : key === "Home"
          ? AI_PANEL_WIDTH.min
          : key === "End"
            ? maxAiPanelWidth(available)
            : null;
  return next === null ? null : fitAiPanelWidth(next, available);
}
