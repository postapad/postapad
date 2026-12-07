import { describe, expect, it, vi } from "vitest";
import { CHANNELS } from "@postapad/core";

const win = {
  isDestroyed: () => false,
  calls: [] as boolean[],
  top: false,
  ignore: true,
  setAlwaysOnTop(on: boolean) {
    this.calls.push(on);
    // Ignores the first request only, like the stale Windows state.
    if (this.ignore) {
      this.ignore = false;
      return;
    }
    this.top = on;
  },
  isAlwaysOnTop() {
    return this.top;
  },
};
vi.mock("electron", () => ({ BrowserWindow: { fromWebContents: () => win } }));

import { registerWindowIpc } from "./window-ipc";

function run(platform: NodeJS.Platform): { result: unknown; calls: boolean[] } {
  win.calls = [];
  win.top = false;
  win.ignore = true;
  let fn: (e: never, ...a: unknown[]) => unknown = () => undefined;
  registerWindowIpc({
    platform,
    handle: (ch, f) => {
      if (ch === CHANNELS.windowAlwaysOnTop) fn = f as typeof fn;
    },
    reject: () => {
      throw new Error("rejected");
    },
    oneArg: (_c, a) => a[0],
  });
  const result = fn({ sender: {} } as never, true);
  return { result, calls: win.calls };
}

describe("keep window on top", () => {
  it("on Windows asks again the other way round when the first request is ignored", () => {
    const r = run("win32");
    expect(r.calls).toEqual([true, false, true]);
    expect(r.result).toBe(true);
  });
  it("elsewhere asks once and reports what the window manager says", () => {
    const r = run("linux");
    expect(r.calls).toEqual([true]);
    expect(r.result).toBe(false);
  });
});
