// Commands for note style and the pinned filter, in the shared registry (palette, menu, shortcuts).
import { NOTE_COLORS, NOTE_SHAPES } from "@postapad/core";
import { t } from "../i18n";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { NOTES_MENU } from "../notes/commands";
import {
  canWrite,
  getNotesState,
  selectedEntry,
  setNoteStyle,
  setPinnedOnly,
} from "../notes/store";
import { colorName, shapeName } from "./names";
import { requestNoteStyle } from "./request";

const styleable = (): boolean => {
  const e = selectedEntry();
  return canWrite() && e !== undefined && e.trashedAt === null && !e.readOnly;
};

export function registerNoteStyleCommands(): void {
  registerCommand({
    id: "note.style",
    title: () => t("cmd.note.style", "Note color and shape..."),
    enabled: styleable,
    run: () => {
      const e = selectedEntry();
      if (e)
        requestNoteStyle({
          id: e.id,
          color: e.color,
          shape: e.shape,
          opener: document.activeElement as HTMLElement | null,
        });
    },
  });
  for (const c of NOTE_COLORS) {
    registerCommand({
      id: `note.color.${c}`,
      title: () => t("cmd.note.color", "Note color: {name}", { name: colorName(c) }),
      enabled: () => styleable() && selectedEntry()!.color !== c,
      run: async () => {
        const e = selectedEntry();
        if (e) await setNoteStyle(e.id, { color: c });
      },
    });
  }
  for (const s of NOTE_SHAPES) {
    registerCommand({
      id: `note.shape.${s}`,
      title: () => t("cmd.note.shape", "Note shape: {name}", { name: shapeName(s) }),
      enabled: () => styleable() && selectedEntry()!.shape !== s,
      run: async () => {
        const e = selectedEntry();
        if (e) await setNoteStyle(e.id, { shape: s });
      },
    });
  }
  registerCommand({
    id: "sidebar.pinnedOnly",
    title: () => t("cmd.sidebar.pinnedOnly", "Show only pinned notes"),
    checked: () => getNotesState().pinnedOnly,
    run: () => setPinnedOnly(!getNotesState().pinnedOnly),
  });
  registerMenuItems(NOTES_MENU, ["-", "note.style", "sidebar.pinnedOnly"]);
}
