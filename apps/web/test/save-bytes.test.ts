import { afterEach, describe, expect, it, vi } from "vitest";
import { saveBytes } from "../src/io/download";
import * as platform from "../src/platform";

afterEach(() => vi.restoreAllMocks());

describe("saveBytes", () => {
  it("sends the file to the desktop save dialog with its name and kind", async () => {
    const saveFile = vi.fn(async () => "saved" as const);
    vi.spyOn(platform, "getPlatform").mockReturnValue({
      kind: "desktop",
      desktop: { saveFile, shellApi: 5 },
    } as unknown as ReturnType<typeof platform.getPlatform>);
    const bytes = new Uint8Array([1, 2]);
    expect(await saveBytes("postapad-export-2026-12-06.zip", bytes, "application/zip")).toBe(true);
    expect(saveFile).toHaveBeenCalledWith({
      suggestedName: "postapad-export-2026-12-06.zip",
      bytes,
      kind: "zip",
    });
  });

  it("reports a cancelled dialog", async () => {
    vi.spyOn(platform, "getPlatform").mockReturnValue({
      kind: "desktop",
      desktop: { saveFile: async () => "cancelled" },
    } as unknown as ReturnType<typeof platform.getPlatform>);
    expect(await saveBytes("a.md", new Uint8Array(), "text/markdown")).toBe(false);
  });
});

describe("saveBytes (.zip.age)", () => {
  const mock = (shellApi: number, saveFile = vi.fn(async () => "saved" as const)) => {
    vi.spyOn(platform, "getPlatform").mockReturnValue({
      kind: "desktop",
      desktop: { saveFile, shellApi },
    } as unknown as ReturnType<typeof platform.getPlatform>);
    return saveFile;
  };
  it("uses the desktop dialog with the age kind on shell 9", async () => {
    const saveFile = mock(9);
    const bytes = new Uint8Array([1]);
    expect(await saveBytes("share.zip.age", bytes, "application/octet-stream")).toBe(true);
    expect(saveFile).toHaveBeenCalledWith({ suggestedName: "share.zip.age", bytes, kind: "age" });
  });
  it("falls back to a browser download on an older shell", async () => {
    const saveFile = mock(8);
    const a = { click: vi.fn(), remove: vi.fn(), style: {} as Record<string, string> };
    vi.stubGlobal("document", { createElement: () => a, body: { append: vi.fn() } });
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:x"), revokeObjectURL: vi.fn() });
    expect(await saveBytes("share.zip.age", new Uint8Array([1]), "application/octet-stream")).toBe(
      true,
    );
    expect(saveFile).not.toHaveBeenCalled();
    expect(a.click).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("saveBytes (.tex)", () => {
  it("uses the desktop dialog with the tex kind", async () => {
    const saveFile = vi.fn(async () => "saved" as const);
    vi.spyOn(platform, "getPlatform").mockReturnValue({
      kind: "desktop",
      desktop: { saveFile, shellApi: 5 },
    } as unknown as ReturnType<typeof platform.getPlatform>);
    const bytes = new Uint8Array([1]);
    expect(await saveBytes("deck.tex", bytes, "application/x-tex")).toBe(true);
    expect(saveFile).toHaveBeenCalledWith({ suggestedName: "deck.tex", bytes, kind: "tex" });
  });

  it("keeps the browser download on the web", async () => {
    vi.spyOn(platform, "getPlatform").mockReturnValue({
      kind: "web",
      desktop: null,
    } as unknown as ReturnType<typeof platform.getPlatform>);
    const a = { click: vi.fn(), remove: vi.fn(), style: {} as Record<string, string> };
    vi.stubGlobal("document", { createElement: () => a, body: { append: vi.fn() } });
    const create = vi.fn(() => "blob:x");
    vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: vi.fn() });
    expect(await saveBytes("deck.tex", new Uint8Array([1]), "application/x-tex")).toBe(true);
    expect(create).toHaveBeenCalled();
    expect(a.click).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
