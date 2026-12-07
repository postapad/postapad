import { describe, expect, it } from "vitest";
import {
  AI_PANEL_STEP,
  dockedAgain,
  fitAiPanelWidth,
  maxAiPanelWidth,
  moveTo,
  placeInMain,
  widthAfterKey,
} from "./placement";

const base = { narrow: false, windowOpen: false } as const;

describe("AI panel placement", () => {
  it("draws the docked places in the main window", () => {
    expect(placeInMain({ ...base, position: "bottom", dock: "bottom" })).toBe("bottom");
    expect(placeInMain({ ...base, position: "right", dock: "right" })).toBe("right");
  });

  it("draws nothing while its own window is open, and the dock until that window is really open", () => {
    expect(placeInMain({ ...base, position: "window", dock: "right", windowOpen: true })).toBe(
      "none",
    );
    expect(placeInMain({ ...base, position: "window", dock: "right" })).toBe("right");
    expect(placeInMain({ ...base, position: "window", dock: "bottom" })).toBe("bottom");
  });

  it("shows the right column under the editor in a narrow window", () => {
    expect(placeInMain({ ...base, narrow: true, position: "right", dock: "right" })).toBe("bottom");
    expect(
      placeInMain({ narrow: true, windowOpen: false, position: "window", dock: "right" }),
    ).toBe("bottom");
  });

  it("remembers a docked place as the place to return to; a window keeps the dock", () => {
    expect(moveTo("right")).toEqual({ aiPanelPosition: "right", aiPanelDock: "right" });
    expect(moveTo("bottom")).toEqual({ aiPanelPosition: "bottom", aiPanelDock: "bottom" });
    expect(moveTo("window")).toEqual({ aiPanelPosition: "window" });
  });

  it("docks back where it was when its window is gone", () => {
    expect(
      dockedAgain({ aiPanelPosition: "window", aiPanelDock: "right", aiPanelWidth: 400 }),
    ).toEqual({ aiPanelPosition: "right" });
    expect(
      dockedAgain({ aiPanelPosition: "bottom", aiPanelDock: "bottom", aiPanelWidth: 400 }),
    ).toBeNull();
  });

  it("keeps the column between its minimum and half of the main area", () => {
    expect(maxAiPanelWidth(2000)).toBe(720);
    expect(maxAiPanelWidth(1000)).toBe(500);
    expect(maxAiPanelWidth(400)).toBe(280);
    expect(fitAiPanelWidth(650, 1000)).toBe(500);
    expect(fitAiPanelWidth(100, 1000)).toBe(280);
    expect(fitAiPanelWidth(401.6, 1000)).toBe(402);
  });

  it("resizes from the keyboard: the splitter is on the left edge, so ArrowLeft widens", () => {
    expect(widthAfterKey("ArrowLeft", 380, 1600)).toBe(380 + AI_PANEL_STEP);
    expect(widthAfterKey("ArrowRight", 380, 1600)).toBe(380 - AI_PANEL_STEP);
    expect(widthAfterKey("Home", 500, 1600)).toBe(280);
    expect(widthAfterKey("End", 380, 1000)).toBe(500);
    expect(widthAfterKey("ArrowRight", 285, 1600)).toBe(280);
    expect(widthAfterKey("a", 380, 1600)).toBeNull();
  });
});
