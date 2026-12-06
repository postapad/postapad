// Note commands in the shared registry (menu, palette, shortcuts). They act on the selected note.
import { t } from "../i18n";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { isAppWindow, isMac } from "../commands/platform";
import { getBindingStatus, subscribeBinding } from "../editor/binding";
import { getActiveEditor } from "../editor/commands";
import { saveNow } from "../editor/save-now";
import { showToast } from "../shell/toast";
import {
  allEntries,
  archiveNote,
  canWrite,
  createNote,
  openNote,
  restoreNote,
  selectedEntry,
  selectedId,
  setPinned,
  trashNote,
  unarchiveNote,
} from "./store";
import { cryptoRandom, pickRandom, randomCandidates } from "./random";

export const NOTES_MENU = "notes";

function onSelected(fn: (id: string) => Promise<unknown>): () => Promise<void> {
  return async () => {
    const e = selectedEntry();
    if (e) await fn(e.id);
  };
}

/**
 * The editor takes the new note asynchronously and is read-only until then (focus cannot land earlier): focus it
 * once it is bound and editable. Gives up after a moment so a stalled load never steals focus later.
 */
function focusEditorWhenReady(id: string): void {
  const ready = () => {
    const st = getBindingStatus();
    return st.id === id && st.readOnly === null;
  };
  // The status changes just before the editor itself becomes editable: focus on the next turn.
  const focus = () =>
    void setTimeout(() => {
      const ed = getActiveEditor();
      if (!ed) return;
      const end = ed.getValue().length; // a new note is only its locked header: start after it
      ed.setSelection(end, end);
      ed.focus();
    }, 0);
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
    if (!ready()) return;
    done();
    focus();
  });
}

/** Trash with a way back: the toast offers Undo (the note is restored, nothing is ever deleted for good). */
export async function trashWithUndo(id: string): Promise<void> {
  if (!(await trashNote(id))) return; // another window kept the note: a notice was shown
  showToast(
    t("toast.trashed", "Moved to trash"),
    {
      label: t("toast.undo", "Undo"),
      run: () => void restoreNote(id).catch((err: unknown) => console.warn("restore failed", err)),
    },
    7000,
  );
}
export async function archiveWithUndo(id: string): Promise<void> {
  await archiveNote(id);
  showToast(t("toast.archived", "Archived"), {
    label: t("toast.undo", "Undo"),
    run: () =>
      void unarchiveNote(id).catch((err: unknown) => console.warn("unarchive failed", err)),
  });
}
export async function unarchiveWithUndo(id: string): Promise<void> {
  await unarchiveNote(id);
  showToast(t("toast.unarchived", "Unarchived"), {
    label: t("toast.undo", "Undo"),
    run: () => void archiveNote(id).catch((err: unknown) => console.warn("archive failed", err)),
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
  registerMenu({ id: NOTES_MENU, title: () => t("menu.notes", "Notes"), order: 25 });

  registerCommand({
    id: "file.newNote",
    title: () => t("cmd.file.newNote", "New note"),
    // A browser tab keeps Ctrl/Cmd+N for a new window and never passes it on: it gets Alt+N (Ctrl+Option+N on a
    // Mac, where plain Option+N is a dead key) instead. Matched by key code, so Korean layouts work too.
    shortcut: isAppWindow() ? "Mod+N" : isMac() ? "Ctrl+Alt+N" : "Alt+N",
    run: async () => {
      focusEditorWhenReady(await createNote());
      hintNewNoteChord();
    },
    enabled: canWrite,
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
    displayOnly: true,
    run: onSelected(archiveWithUndo),
    enabled: () => live() && !selectedEntry()!.archived && !selectedEntry()!.readOnly,
  });
  registerCommand({
    id: "note.unarchive",
    title: () => t("cmd.note.unarchive", "Unarchive note"),
    shortcut: "A",
    displayOnly: true,
    run: onSelected(unarchiveWithUndo),
    enabled: () => live() && selectedEntry()!.archived && !selectedEntry()!.readOnly,
  });
  registerCommand({
    id: "note.pin",
    title: () =>
      selectedEntry()?.pinned ? t("cmd.note.unpin", "Unpin note") : t("cmd.note.pin", "Pin note"),
    run: onSelected((id) => setPinned(id, !selectedEntry()!.pinned)),
    enabled: () => live() && !selectedEntry()!.readOnly,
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

  registerMenuItems("file", ["file.newNote", "file.save"]);
  registerMenuItems(NOTES_MENU, [
    "notes.random",
    "-",
    "note.pin",
    "note.archive",
    "note.unarchive",
    "-",
    "note.delete",
    "note.restore",
  ]);
}
