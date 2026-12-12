import { describe, expect, it } from "vitest";
import { isReservedChord, matchShortcut, type KeyLike } from "../src/commands/keymap";
import { exportArchiveName, profileFileSlug } from "../src/io/exportPlan";

const ev = (o: Partial<KeyLike>): KeyLike => ({
  key: "",
  code: "",
  altKey: false,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  ...o,
});

// The window finder took the chord the profile menu used to have; profiles have no shortcut of their own now.
const PROFILE_SHORTCUT = "Mod+Alt+P";

describe("window finder shortcut", () => {
  it("is reserved for the window finder", () => {
    expect(isReservedChord(PROFILE_SHORTCUT, false)).toBe(true);
    expect(isReservedChord(PROFILE_SHORTCUT, true)).toBe(true);
  });
  it("matches by key position, also with a Korean layout or a Mac Option symbol", () => {
    expect(
      matchShortcut(
        ev({ key: "ㅔ", code: "KeyP", ctrlKey: true, altKey: true }),
        PROFILE_SHORTCUT,
        false,
      ),
    ).toBe(true);
    expect(
      matchShortcut(
        ev({ key: "π", code: "KeyP", metaKey: true, altKey: true }),
        PROFILE_SHORTCUT,
        true,
      ),
    ).toBe(true);
    expect(
      matchShortcut(ev({ key: "p", code: "KeyP", ctrlKey: true }), PROFILE_SHORTCUT, false),
    ).toBe(false);
  });
});

describe("profile export file name", () => {
  const d = new Date(2026, 11, 6);
  it("keeps the default name for the default profile", () => {
    expect(exportArchiveName(d)).toBe("postapad-export-2026-12-06.zip");
    expect(exportArchiveName(d, null)).toBe("postapad-export-2026-12-06.zip");
  });
  it("adds the profile name as a safe slug", () => {
    expect(exportArchiveName(d, "Work")).toBe("postapad-Work-export-2026-12-06.zip");
    expect(profileFileSlug(" a/b:c  d ")).toBe("a-b-c-d");
    expect(profileFileSlug("업무 노트")).toBe("업무-노트");
    expect(profileFileSlug("///")).toBe("profile");
  });
});
