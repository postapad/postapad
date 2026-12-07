import { describe, expect, it } from "vitest";
import {
  DEFAULT_PROFILE_ID,
  SETTINGS_KEY as CORE_SETTINGS_KEY,
  profileStoreNames,
  normalizeSettings,
} from "@postapad/core";
import { BOARDS_VERSION as APP_VERSION, parseBoards } from "../board/boards";
import { parseParams } from "./flags";
import {
  BOARDS_VERSION,
  BOARD_LAYOUT_KEY,
  BOARD_OPEN_KEY,
  SETTINGS_KEY,
  initialLocalStorage,
} from "./seed";
import { sampleVault } from "./vault";

describe("demo seed", () => {
  it("uses the app's own key names", () => {
    const names = profileStoreNames(DEFAULT_PROFILE_ID);
    expect(SETTINGS_KEY).toBe(CORE_SETTINGS_KEY);
    expect(BOARD_LAYOUT_KEY).toBe(names.boardLayout);
    expect(BOARD_OPEN_KEY).toBe(names.boardOpen);
  });

  it.each(["en", "ko"] as const)("seeds settings and a board the app reads back (%s)", (lang) => {
    const p = parseParams(`?scene=board&lang=${lang}&theme=dark`, false);
    const seed = initialLocalStorage(p);
    const s = normalizeSettings(JSON.parse(seed[SETTINGS_KEY]!) as Record<string, unknown>);
    expect(s).toMatchObject({ lang, theme: "dark", uiStyle: "cubical", cat: false });
    const board = parseBoards(seed[BOARD_LAYOUT_KEY]);
    const vault = sampleVault(p);
    expect(Object.keys(board.boards[0]!.items).sort()).toEqual(
      vault.board.map(([id]) => id).sort(),
    );
    expect(BOARDS_VERSION).toBe(APP_VERSION);
  });

  it("leaves the board out of the empty scene", () => {
    const seed = initialLocalStorage(parseParams("?scene=empty", false));
    expect(seed[BOARD_LAYOUT_KEY]).toBeUndefined();
  });
});
