import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeAiDialog,
  getAiDialog,
  isAiPanelVisible,
  openAiDialog,
  resetAiPanelStateForTests,
  setAiPanelVisible,
  subscribeAiPanel,
  toggleAiPanel,
} from "./state";

beforeEach(resetAiPanelStateForTests);

describe("panel state", () => {
  it("starts hidden, toggles, and notifies only on a change", () => {
    const fn = vi.fn();
    subscribeAiPanel(fn);
    expect(isAiPanelVisible()).toBe(false);
    setAiPanelVisible(false);
    expect(fn).not.toHaveBeenCalled();
    toggleAiPanel();
    expect(isAiPanelVisible()).toBe(true);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("a dismissed or replaced picker resolves null, a chosen one keeps its target", () => {
    const opts = { prompt: "p", context: { noteId: null, text: "" } };
    const a = vi.fn();
    openAiDialog({ kind: "pick", opts, resolve: a });
    closeAiDialog();
    expect(a).toHaveBeenCalledWith(null);
    expect(getAiDialog()).toBeNull();

    const b = vi.fn();
    const c = vi.fn();
    openAiDialog({ kind: "pick", opts, resolve: b });
    openAiDialog({ kind: "pick", opts, resolve: c });
    expect(b).toHaveBeenCalledWith(null);
    expect(c).not.toHaveBeenCalled();

    c.mockImplementationOnce(() => undefined);
    const d = getAiDialog();
    if (d?.kind === "pick") d.resolve({ providerId: "p1", model: "m" });
    closeAiDialog();
    expect(c).toHaveBeenNthCalledWith(1, { providerId: "p1", model: "m" });
  });
});
