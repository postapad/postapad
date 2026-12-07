// A desktop shell of API 4 (app 0.1.0) has no AI bridge. A downloaded web layer must still boot and keep AI shut.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_GLOBAL,
  normalizeAiSettings,
  type Settings,
  DEFAULT_SETTINGS,
} from "@postapad/core";
import { fakeDesktop } from "../src/desktop/fake-api";
import * as platform from "../src/platform";
import { selectPlatform } from "../src/platform";
import * as store from "../src/settings/store";
import { settingsGateSource, whenAiAvailable } from "../src/ai/gate";
import { currentAiRuntime, appKeyStore } from "../src/ai/app-ai";
import { loadAgyEnabled, isAgyEnabled } from "../src/ai/agy-state";
import { saveBytes } from "../src/io/download";

afterEach(() => vi.restoreAllMocks());

const aiOn: Settings = {
  ...DEFAULT_SETTINGS,
  ai: normalizeAiSettings({
    enabled: true,
    providers: [
      { id: "local", kind: "openai-compatible", baseUrl: "http://localhost:11434/v1", model: "m" },
    ],
  }),
};

function useShell(shellApi: 4 | 5) {
  const fake = shellApi === 4 ? fakeDesktop({ shellApi: 4 }) : fakeDesktop();
  const bridge = selectPlatform({ [DESKTOP_GLOBAL]: fake.api });
  vi.spyOn(platform, "getPlatform").mockReturnValue(bridge);
  vi.spyOn(store, "getSettings").mockReturnValue(aiOn);
  return { fake, bridge };
}

describe("shell API 4 (no AI bridge)", () => {
  it("is still accepted as a desktop shell, without `ai`", () => {
    const { bridge, fake } = useShell(4);
    expect(bridge.desktop).not.toBeNull();
    expect(bridge.desktop?.shellApi).toBe(4);
    expect("ai" in fake.api).toBe(false);
    expect(bridge.desktop?.ai).toBeUndefined();
  });

  it("keeps the gate closed and registers no AI commands", () => {
    useShell(4);
    expect(settingsGateSource.isAvailable()).toBe(false);
    const register = vi.fn(() => undefined);
    const off = whenAiAvailable(register);
    expect(register).not.toHaveBeenCalled();
    off();
  });

  it("builds no runtime, and the boot-time lookups do not throw", async () => {
    useShell(4);
    expect(currentAiRuntime()).toBeNull();
    expect(() => appKeyStore()).not.toThrow();
    await expect(loadAgyEnabled()).resolves.toBeUndefined();
    expect(isAgyEnabled()).toBe(false);
  });

  it("opens the gate on shell API 5 once the shell offers the CLI or an HTTP provider is set", () => {
    useShell(5);
    expect(settingsGateSource.isAvailable()).toBe(true);
  });

  it("saves .tex as a browser download, other kinds through the shell dialog", async () => {
    const { fake } = useShell(4);
    const saveFile = vi.fn(async () => "saved" as const);
    (fake.api as unknown as { saveFile: typeof saveFile }).saveFile = saveFile;
    const a = { click: vi.fn(), remove: vi.fn(), style: {} as Record<string, string> };
    vi.stubGlobal("document", { createElement: () => a, body: { append: vi.fn() } });
    vi.stubGlobal("URL", { createObjectURL: () => "blob:x", revokeObjectURL: vi.fn() });
    expect(await saveBytes("deck.tex", new Uint8Array([1]), "application/x-tex")).toBe(true);
    expect(saveFile).not.toHaveBeenCalled();
    expect(a.click).toHaveBeenCalled();
    await saveBytes("a.md", new Uint8Array([1]), "text/markdown");
    expect(saveFile).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
