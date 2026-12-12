// What the group tree needs from its owner: the data it shows and the actions its clicks run. Two owners: this window
// (`localGroupActions`: the note store, as the sidebar always did) and the group window, which sends every action to
// the main window and shows the snapshot it gets back (groups-window.tsx).
import type { GroupPath } from "@postapad/core";
import {
  createGroup,
  createNote,
  moveNote,
  renameGroup,
  setGroupFilter,
  trashGroup,
} from "../notes/store";
import { canDetach, detachNote } from "../windows/detach";
import { requestNoteMenu, type NoteMenuRequest } from "./noteMenuRequest";
import { showNoteInEditor } from "./showNote";
import { createOverview, overviewForGroup } from "../notes/overview";
import { applyPrefsPatch, type PrefsPatch } from "./group-prefs";
import type { GroupRow, TreeNote } from "./groups";

export interface GroupTreeData {
  rows: GroupRow[];
  groups: GroupPath[];
  /** Notes (outside the trash) by the group they sit in directly. */
  notes: Map<GroupPath, TreeNote[]>;
  /** Notes that are in no group. */
  loose: number;
  /** The groups were read at least once. */
  loaded: boolean;
}

/** What a click in the tree does. Changes return a promise that rejects with the reason (shown under the tree). */
export interface GroupActions {
  createGroup(path: GroupPath): Promise<void>;
  renameGroup(from: GroupPath, to: GroupPath): Promise<void>;
  trashGroup(path: GroupPath): Promise<void>;
  moveNote(noteId: string, dest: GroupPath): Promise<void>;
  /** Creates a note in the group and shows it in the editor. */
  newNoteIn(path: GroupPath): Promise<void>;
  /** Changes the tree's preferences (sort, pins, low-attention notes, manual order); the owner stores them. */
  setPrefs(patch: PrefsPatch): void;
  /** Filters the note list by a group (`null`: no filter). */
  setFilter(path: GroupPath | null): void;
  /** Opens the group's overview page, creating it first when the group has none. Absent in the group window. */
  openOverview?: (path: GroupPath) => Promise<void>;
  /** Whether the group has an overview page (what the menu item says). */
  hasOverview?: (path: GroupPath) => boolean;
  /** Shows a note in the editor. */
  showNote(noteId: string): void;
  /** Double click on a note: it moves into its own window (straight from the gesture). */
  detachNote(noteId: string): void;
  /** The note's context menu; absent where the menu is not available (the group window). */
  noteMenu?: (r: NoteMenuRequest) => void;
}

export const localGroupActions: GroupActions = {
  createGroup,
  renameGroup,
  trashGroup: async (path) => {
    await trashGroup(path);
  },
  moveNote,
  newNoteIn: async (path) => {
    const id = await createNote("", { group: path });
    showNoteInEditor(id);
  },
  openOverview: async (path) => {
    const id = overviewForGroup(path)?.id ?? (await createOverview(path));
    showNoteInEditor(id);
  },
  hasOverview: (path) => overviewForGroup(path) !== null,
  setPrefs: applyPrefsPatch,
  setFilter: setGroupFilter,
  showNote: showNoteInEditor,
  detachNote: (id) => {
    if (canDetach(id)) detachNote(id);
  },
  noteMenu: requestNoteMenu,
};
