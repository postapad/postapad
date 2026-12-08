// The desktop declaration of plugin network origins: once per page, the connect lock's list, never a rejection.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopPlugins } from "@postapad/core";
import {
  declareDesktopPluginNet,
  resetDesktopPluginNetForTests,
  whenDesktopPluginNetDeclared,
} from "./desktop-net";

function shell(result: Promise<void> = Promise.resolve()) {
  const declareNet = vi.fn<DesktopPlugins["declareNet"]>(() => result);
  const plugins: DesktopPlugins = {
    declareNet,
    downloadFromUrl: () => Promise.resolve({ ok: false, error: "cancelled" }),
  };
  return { plugins, declareNet };
}

afterEach(() => {
  resetDesktopPluginNetForTests();
  vi.unstubAllGlobals();
});

describe("declareDesktopPluginNet", () => {
  it("declares the granted origins once; later calls return the first declaration", async () => {
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => (k === "postapad:plugin-net" ? '["https://a.example"]' : null),
    });
    const s = shell();
    const first = declareDesktopPluginNet(s.plugins);
    expect(declareDesktopPluginNet(s.plugins)).toBe(first);
    await first;
    expect(s.declareNet).toHaveBeenCalledTimes(1);
    expect(s.declareNet).toHaveBeenCalledWith(["https://a.example"]);
  });

  it("declares nothing when no origin is granted or storage is unreadable", async () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    const s = shell();
    await declareDesktopPluginNet(s.plugins);
    expect(s.declareNet).toHaveBeenCalledWith([]);
  });

  it("swallows a refusal, and requests wait for the declaration", async () => {
    vi.stubGlobal("localStorage", { getItem: () => null });
    await expect(whenDesktopPluginNetDeclared()).resolves.toBeUndefined();
    let refuse: (e: Error) => void = () => undefined;
    const s = shell(
      new Promise<void>((_resolve, reject) => {
        refuse = reject;
      }),
    );
    void declareDesktopPluginNet(s.plugins);
    let done = false;
    const waiting = whenDesktopPluginNetDeclared().then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    refuse(new Error("not-main-window"));
    await waiting;
    expect(done).toBe(true);
  });
});
