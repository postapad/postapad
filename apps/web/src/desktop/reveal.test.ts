import { describe, expect, it, vi } from "vitest";
import { fakeDesktop } from "./fake-api";
import { revealNote, revealTitle } from "./reveal";

const ID = "01JFD3R0000000000000000002";

describe("reveal in the file manager", () => {
  it("sends only the note id, never a path", async () => {
    const f = fakeDesktop();
    const reveal = vi.spyOn(f.api.vault, "reveal");
    await revealNote(f.api, ID);
    expect(reveal).toHaveBeenCalledExactlyOnceWith(ID);
  });

  it("asks for the vault folder when there is no note", async () => {
    const f = fakeDesktop();
    const reveal = vi.spyOn(f.api.vault, "reveal");
    await revealNote(f.api, null);
    expect(reveal).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("falls back to the vault folder when the note cannot be shown", async () => {
    const f = fakeDesktop();
    const reveal = vi
      .spyOn(f.api.vault, "reveal")
      .mockRejectedValueOnce(new Error("outside-vault"))
      .mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await revealNote(f.api, ID);
    expect(reveal.mock.calls).toEqual([[ID], []]);
  });

  it("names the platform's file manager", () => {
    expect(revealTitle({ os: "windows" })).toBe("Reveal in Explorer");
    expect(revealTitle({ os: "linux" })).toBe("Reveal in file manager");
  });
});
