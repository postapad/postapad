// Note commands in the shared registry (menu, palette, shortcuts). They act on the selected note.
import { t } from "../i18n";
import { MENU } from "../commands/builtin";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { isAppWindow, isMac } from "../commands/platform";
import { getBindingStatus, subscribeBinding } from "../editor/binding";
import { getActiveEditor } from "../editor/commands";
import { saveNow } from "../editor/save-now";
import { showToast } from "../shell/toast";
import { windowsAvailable } from "../windows/registry";
import { newNoteInNewWindow } from "../windows/new-note";
import { setSettings, getSettings } from "../settings";
import { requestNoteSearchFocus } from "./search-focus";
import { requestSplit } from "./split-ui";
import { openFindInEditor } from "../editor/search-extension";
import {
  allEntries,
  archiveNote,
  canWrite,
  createNote,
  openNote,
  restoreNote,
  selectedEntry,
  selectedId,
  setOverview,
  setPinned,
  trashNote,
  unarchiveNote,
} from "./store";
import { cleanUpEmptyNotes, startPruning, trackNewNote } from "./prune";
import { cryptoRandom, pickRandom, randomCandidates } from "./random";

export const NOTES_MENU = "notes";

function onSelected(fn: (id: string) => Promise<unknown>): () => Promise<void> {
  return async () => {
    const e = selectedEntry();
    if (e) await fn(e.id);
  };
}

/** Focus is in a field or dialog outside the editor (`start`: where it was when the note was created). */
function typingElsewhere(start: Element | null): boolean {
  const a = document.activeElement;
  if (!a || a === start || a === document.body || getActiveEditor()?.hasFocus()) return false;
  return (
    a.matches("input, textarea, select, [contenteditable]:not([contenteditable='false'])") ||
    a.closest("dialog[open]") !== null
  );
}

/**
 * The editor takes the new note asynchronously and is read-only until then (focus cannot land earlier): focus it
 * once it is bound and editable. Gives up after a moment so a stalled load never steals focus later, and gives up
 * at once when another note is selected meanwhile or the user went on in another field: a late focus would move the
 * caret of a note opened since (a roll-up's line) or take the keyboard from that field.
 */
function focusEditorWhenReady(id: string): void {
  const start = document.activeElement;
  const mine = () => selectedId()?.toUpperCase() === id.toUpperCase();
  const ready = () => {
    const st = getBindingStatus();
    return st.id === id && st.readOnly === null;
  };
  // The status changes just before the editor itself becomes editable, in the same synchronous step: a microtask
  // runs once that step is over (an order, not a delay), before any later input can reach the editor.
  const focus = () =>
    queueMicrotask(() => {
      const ed = getActiveEditor();
      if (!ed || ed.isReadOnly() || !mine() || typingElsewhere(start)) return;
      const end = ed.getValue().length; // a new note is only its locked header: start after it
      ed.setSelection(end, end);
      ed.focus();
    });
  if (ready()) {
    focus();
    return;
  }
  let off: (() => void) | null = null;
  const done = () => {
    clearTimeout(timer);
    off?.();
  };
  const timer = setTimeout(done, 3000);
  off = subscribeBinding(() => {
    if (!mine()) {
      done();
      return;
    }
    if (!ready()) return;
    done();
    focus();
  });
}

/** What Undo does besides reversing the change: bring the note back into the editor when it was open. */
export interface UndoOptions {
  /** Select the note again on Undo even when it was not the open note (the list key path). */
  reselect?: boolean;
}

/** Undo for a list action: reverse it, then select the note again if it was open (or `reselect`). */
function undoAction(id: string, reverse: () => Promise<unknown>, reselect: boolean, what: string) {
  return () =>
    void reverse()
      .then(() => (reselect ? openNote(id) : null))
      .catch((err: unknown) => console.warn(`${what} failed`, err));
}

/** Trash with a way back: the toast offers Undo (the note is restored, nothing is ever deleted for good). */
export async function trashWithUndo(id: string, opts: UndoOptions = {}): Promise<void> {
  const wasOpen = selectedId() === id.toUpperCase();
  if (!(await trashNote(id))) return; // another window kept the note: a notice was shown
  showToast(
    t("toast.trashed", "Moved to trash"),
    {
      label: t("toast.undo", "Undo"),
      run: undoAction(id, () => restoreNote(id), wasOpen || opts.reselect === true, "restore"),
    },
    7000,
  );
}
export async function archiveWithUndo(id: string, opts: UndoOptions = {}): Promise<void> {
  await archiveNote(id);
  showToast(t("toast.archived", "Archived"), {
    label: t("toast.undo", "Undo"),
    run: undoAction(id, () => unarchiveNote(id), opts.reselect === true, "unarchive"),
  });
}
export async function unarchiveWithUndo(id: string, opts: UndoOptions = {}): Promise<void> {
  await unarchiveNote(id);
  showToast(t("toast.unarchived", "Unarchived"), {
    label: t("toast.undo", "Undo"),
    run: undoAction(id, () => archiveNote(id), opts.reselect === true, "archive"),
  });
}

const NEW_NOTE_HINT_KEY = "postapad:hint:new-note-chord";

/** In a browser tab Ctrl+N belongs to the browser: say once which chord creates a note instead. */
function hintNewNoteChord(): void {
  if (isAppWindow()) return;
  try {
    if (localStorage.getItem(NEW_NOTE_HINT_KEY)) return;
    localStorage.setItem(NEW_NOTE_HINT_KEY, "1");
  } catch {
    return; // storage unavailable: no hint rather than one on every note
  }
  showToast(
    t(
      "toast.newNoteChord",
      "Tip: a browser tab keeps Ctrl+N for a new window. Press {chord} to create a note, or install the app to use Ctrl+N.",
      { chord: isMac() ? "Ctrl+Option+N" : "Alt+N" },
    ),
    undefined,
    9000,
  );
}

export function registerNoteCommands(): void {
  startPruning();
  registerMenu({ id: NOTES_MENU, title: () => t("menu.notes", "Notes"), order: 25 });

  registerCommand({
    id: "file.newNote",
    title: () => t("cmd.file.newNote", "New note"),
    // A browser tab keeps Ctrl/Cmd+N for a new window and never passes it on: it gets Alt+N (Ctrl+Option+N on a
    // Mac, where plain Option+N is a dead key) instead. Matched by key code, so Korean layouts work too.
    shortcut: isAppWindow() ? "Mod+N" : isMac() ? "Ctrl+Alt+N" : "Alt+N",
    noForward: true, // a plugin frame may not trigger this shortcut
    run: async () => {
      const id = await createNote();
      trackNewNote(id);
      focusEditorWhenReady(id);
      hintNewNoteChord();
    },
    enabled: canWrite,
  });
  registerCommand({
    id: "file.newNoteWindow",
    title: () => t("cmd.file.newNoteWindow", "New note in a new window"),
    // Ctrl+Alt+N (Cmd+Option+N on a Mac) works in a browser tab too: only the plain Ctrl/Cmd+N is the browser's.
    shortcut: "Mod+Alt+N",
    noForward: true, // a plugin frame may not trigger this shortcut
    run: newNoteInNewWindow,
    enabled: () => canWrite() && windowsAvailable(),
  });
  registerCommand({
    id: "edit.find",
    title: () => t("cmd.edit.find", "Find in note"),
    shortcut: "Mod+F",
    displayOnly: true, // the editor's own key handles it while the note has focus; the menu and palette call this
    run: () => void openFindInEditor(),
    enabled: () => getActiveEditor() !== null,
  });
  registerCommand({
    id: "notes.searchAll",
    title: () => t("cmd.notes.searchAll", "Search all notes"),
    shortcut: "Mod+Shift+F",
    run: () => {
      if (!getSettings().sidebarVisible) void setSettings({ sidebarVisible: true });
      requestNoteSearchFocus();
    },
  });
  registerCommand({
    id: "file.save",
    title: () => t("cmd.file.save", "Save"),
    shortcut: "Mod+S",
    capture: true, // also in dialogs and text fields: the browser's "save page" dialog must never open
    run: async () => {
      await saveNow();
      // A failed write, a conflict or a vanished note keeps the text pending: never claim it was saved.
      const st = getBindingStatus();
      if (st.saveFailed || st.conflict !== null || st.missing === "notice")
        showToast(t("toast.notSaved", "Not saved yet. See the message above the note."));
      else showToast(t("toast.saved", "Saved"));
    },
  });
  const live = () => {
    const e = selectedEntry();
    return canWrite() && e?.trashedAt === null;
  };
  registerCommand({
    id: "note.delete",
    title: () => t("cmd.note.delete", "Move note to trash"),
    shortcut: "Delete", // acts in the note list only (handled there)
    noForward: true, // a plugin frame may not trigger this shortcut
    displayOnly: true,
    run: onSelected(trashWithUndo),
    enabled: live,
  });
  registerCommand({
    id: "note.restore",
    title: () => t("cmd.note.restore", "Restore note from trash"),
    run: onSelected(restoreNote),
    enabled: () => canWrite() && selectedEntry()?.trashedAt != null,
  });
  registerCommand({
    id: "note.archive",
    title: () => t("cmd.note.archive", "Archive note"),
    shortcut: "A",
    noForward: true, // a plugin frame may not trigger this shortcut
    displayOnly: true,
    run: onSelected(archiveWithUndo),
    enabled: () => live() && !selectedEntry()!.archived && !selectedEntry()!.readOnly,
  });
  registerCommand({
    id: "note.unarchive",
    title: () => t("cmd.note.unarchive", "Unarchive note"),
    shortcut: "A",
    noForward: true, // a plugin frame may not trigger this shortcut
    displayOnly: true,
    run: onSelected(unarchiveWithUndo),
    enabled: () => live() && selectedEntry()!.archived && !selectedEntry()!.readOnly,
  });
  registerCommand({
    id: "note.split",
    title: () => t("cmd.note.split", "Split into notes…"),
    run: async () => {
      const id = selectedId();
      if (id) await requestSplit(id);
    },
    enabled: () => live() && !selectedEntry()!.readOnly,
  });
  registerCommand({
    id: "note.pin",
    title: () =>
      selectedEntry()?.pinned ? t("cmd.note.unpin", "Unpin note") : t("cmd.note.pin", "Pin note"),
    run: onSelected((id) => setPinned(id, !selectedEntry()!.pinned)),
    enabled: () => live() && !selectedEntry()!.readOnly,
  });
  registerCommand({
    id: "note.overview",
    title: () =>
      selectedEntry()?.overview
        ? t("cmd.note.overviewOff", "Stop using note as group overview")
        : t("cmd.note.overviewOn", "Use note as group overview"),
    run: onSelected((id) => setOverview(id, !selectedEntry()!.overview)),
    enabled: () => live() && !selectedEntry()!.readOnly && selectedEntry()!.group !== "",
  });

  registerCommand({
    id: "notes.random",
    title: () => t("cmd.notes.random", "Random note"),
    run: async () => {
      const pick = pickRandom(randomCandidates(allEntries(), selectedId()), cryptoRandom);
      if (pick) await openNote(pick.id);
      else showToast(t("toast.randomNone", "No other note to open."));
    },
  });

  registerCommand({
    id: "notes.cleanUpEmpty",
    title: () => t("cmd.notes.cleanUpEmpty", "Clean up empty notes"),
    run: async () => {
      await cleanUpEmptyNotes();
    },
    enabled: canWrite,
  });

  registerCommand({
    id: "view.toggleNoteEmbeds",
    title: () => t("cmd.view.toggleNoteEmbeds", "Show linked notes inline"),
    checked: () => getSettings().noteEmbedDisplay === "inline",
    run: () =>
      void setSettings({
        noteEmbedDisplay: getSettings().noteEmbedDisplay === "inline" ? "link" : "inline",
      }),
  });

  registerMenuItems("file", ["file.newNote", "file.newNoteWindow", "file.save"]);
  registerMenuItems("edit", ["-", "edit.find", "notes.searchAll"]);
  registerCommand({
    id: "view.toggleNoteEmbedEdit",
    title: () => t("cmd.view.toggleNoteEmbedEdit", "Edit linked notes inline"),
    checked: () => getSettings().noteEmbedEdit,
    // Only boxes can be edited: with linked notes shown as links there is nothing to edit.
    enabled: () => getSettings().noteEmbedDisplay === "inline",
    run: () => void setSettings({ noteEmbedEdit: !getSettings().noteEmbedEdit }),
  });

  registerMenuItems(MENU.view, ["-", "view.toggleNoteEmbeds", "view.toggleNoteEmbedEdit"]);
  registerMenuItems(NOTES_MENU, [
    "notes.random",
    "notes.cleanUpEmpty",
    "-",
    "note.pin",
    "note.split",
    "note.archive",
    "note.unarchive",
    "note.overview",
    "-",
    "note.delete",
    "note.restore",
  ]);
}
