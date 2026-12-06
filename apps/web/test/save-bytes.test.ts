import { afterEach, describe, expect, it, vi } from "vitest";
import { saveBytes } from "../src/io/download";
import * as platform from "../src/platform";

afterEach(() => vi.restoreAllMocks());

describe("saveBytes", () => {
  it("sends the file to the desktop save dialog with its name and kind", async () => {
    const saveFile = vi.fn(async () => "saved" as const);
    vi.spyOn(platform, "getPlatform").mockReturnValue({
      kind: "desktop",
      desktop: { saveFile },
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
