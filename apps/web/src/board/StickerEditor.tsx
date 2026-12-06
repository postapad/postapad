// Editing a note inside its sticker. The sticker body becomes a compact editor (the same CodeMirror editor, in
// Formatted mode, with the same links and labels) bound to the note by a NoteBinding: the same load, debounced
// save, flush and `updated` rules as the main editor. Only one writer per note: a sticker is edited only after the
// main editor let go of that note (see startEdit in BoardPane), and opening the note in the main editor writes what
// the sticker still holds first (the notes store asks every binding before it changes a note).
// Esc, a click outside or leaving the board ends the edit; text typed so far is written first. Esc and the
// outside click wait for an IME composition to finish.
import { useEffect, useRef, useState } from "preact/hooks";
import { getPickerTarget } from "../dates/picker-store";
import { t, useLang } from "../i18n";
import { NoteBinding, type BindingStatus } from "../editor/binding";
import type { CmEditor } from "../editor/cm-editor";
import { linkCompleteOptions } from "../editor/links/app-links";
import { openOutside } from "../editor/open-link";
import { createTypingKeyHandler } from "../editor/typing-keys";
import { isImeProcessKey } from "../ime-key";
import { isMac } from "../commands/platform";
import { getLabelDefs, subscribeLabels } from "../labels/store";
import { resolveLink } from "../notes";
import { registerBeforeReload } from "../update";
import { addBeforeChange } from "../notes/store";
import { openLink } from "../editor/open-link";

export interface StickerEditorProps {
  id: string;
  /** The edit ended (Esc, click outside): the sticker shows its preview again. */
  onClose: () => void;
  /** A note link was opened from the sticker. */
  onOpenNote: (id: string) => void;
}

const reasonText = (st: BindingStatus): string | null => {
  if (st.conflict)
    return t(
      "board.edit.conflict",
      "This note changed elsewhere while you edited it. Choose which version stays here; the other one is kept as a new note.",
    );
  if (st.missing === "notice")
    return t("board.edit.missing", "This note is no longer in storage. Your text is kept.");
  if (st.saveFailed)
    return t("board.edit.saveFailed", "Could not save. Your text is kept and saving is retried.");
  switch (st.readOnly) {
    case "trashed":
      return t("board.edit.trashed", "This note is in the Trash and cannot be edited.");
    case "format":
      return t("board.edit.format", "This note is read-only: it is from a newer format.");
    case "other-window":
      return t("board.edit.otherWindow", "This note is open in its own window.");
    case "other-tab":
      return t("board.edit.otherTab", "Another tab is editing your notes; this one is read-only.");
    default:
      return null;
  }
};

export function StickerEditor({ id, onClose, onOpenNote }: StickerEditorProps) {
  useLang();
  const host = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const live = useRef<{ ed: CmEditor; binding: NoteBinding } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const open = useRef(onOpenNote);
  open.current = onOpenNote;
  const [status, setStatus] = useState<BindingStatus | null>(null);
  // Set once the note is being handed to another writer: nothing more is typed into this editor.
  const ended = useRef(false);

  const finish = async (): Promise<void> => {
    const l = live.current;
    if (l?.ed.isComposing()) await l.ed.commitComposition();
    close.current();
  };

  useEffect(() => {
    let cancelled = false;
    let ed: CmEditor | null = null;
    let binding: NoteBinding | null = null;
    const offs: (() => void)[] = [];
    import("../editor/cm-editor")
      .then(({ CmEditor: Editor }) => {
        if (cancelled || !host.current) return;
        const created = new Editor(host.current, {
          label: t("board.edit.label", "Edit note text"),
          placeholder: t("editor.placeholder", "Start writing…"),
          mode: "formatted",
          isMac,
          linkComplete: linkCompleteOptions,
          onOpenLink: (hit) => {
            if (hit.kind === "note") {
              const found = resolveLink(hit.target);
              const key = found.state === "ok" ? found.keys[0] : undefined;
              if (key) {
                open.current(key);
                return;
              }
            }
            if (hit.kind === "url") {
              openOutside(hit.url);
              return;
            }
            openLink(hit); // says why a link does not open
          },
          onKeyDown: createTypingKeyHandler({
            mac: isMac,
            readOnly: () => {
              if (ended.current) return true;
              const b = live.current?.binding;
              return b?.getStatus().readOnly !== null;
            },
          }),
        });
        ed = created;
        // The sticker shows the note's text only: the frontmatter block never appears (it stays protected).
        created.setPrefixHidden(true);
        created.setLabelDefs(getLabelDefs());
        // Label colours and names changed while this editor is open: its chips follow.
        offs.push(subscribeLabels(() => created.setLabelDefs(getLabelDefs())));
        const b = new NoteBinding(created, { target: () => id });
        binding = b;
        live.current = { ed: created, binding: b };
        offs.push(registerBeforeReload(() => b.flush()));
        // The note is about to be read or changed by someone else (opened in the main editor, trashed...): in
        // order, finish any composition, lock this editor, write its text, lock again (writing may re-enable it)
        // and end the edit. Nothing typed after the lock is accepted, so nothing can land after the read.
        offs.push(
          addBeforeChange(async (noteId) => {
            if (noteId.toUpperCase() !== id.toUpperCase()) return;
            if (created.isComposing()) await created.commitComposition();
            ended.current = true;
            created.setReadOnly(true);
            await b.flush();
            created.setReadOnly(true);
            close.current();
          }),
        );
        let focused = false;
        const sync = () => {
          setStatus(b.getStatus());
          // Once the note is loaded and writable the caret goes to its end, ready for typing.
          if (!focused && b.getStatus().readOnly === null && b.getStatus().id === id) {
            focused = true;
            // The editor is made writable right after the status changes: focus once that is done.
            queueMicrotask(() => {
              if (cancelled) return;
              created.setSelection(created.getLineView().length);
              created.focus();
            });
          }
        };
        offs.push(b.subscribe(sync));
        sync();
      })
      .catch(() => {
        if (!cancelled) close.current();
      });
    return () => {
      cancelled = true;
      offs.forEach((f) => f());
      live.current = null;
      const e = ed;
      const b = binding;
      // The text typed so far is written, then the editor is released (never dropped).
      void (async () => {
        try {
          await b?.flush();
        } catch (err) {
          console.warn("sticker edit: could not write the text now; it is kept for a retry", err);
        } finally {
          b?.dispose();
          e?.destroy();
        }
      })();
    };
  }, [id]);

  // A click outside ends the edit.
  useEffect(() => {
    const away = (e: PointerEvent) => {
      // The date picker opened from a chip in this editor belongs to it: pressing in the picker is not "outside".
      if (getPickerTarget() !== null) return;
      if (wrap.current && !wrap.current.contains(e.target as Node)) void finish();
    };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, []);

  const note = status ? reasonText(status) : null;
  return (
    <div
      class="board-card-editor-wrap"
      ref={wrap}
      data-testid="board-editor-wrap"
      onKeyDownCapture={(e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        if (e.isComposing || isImeProcessKey(e)) return;
        if (live.current?.ed.isLinkListOpen()) return; // Esc closes the list of notes first
        e.preventDefault();
        e.stopPropagation();
        void finish();
      }}
    >
      <div
        class="editor-host board-card-editor"
        ref={host}
        data-testid="board-editor"
        data-mode="formatted"
      />
      {note && (
        <div class="board-edit-note" role="status" data-testid="board-edit-note">
          <span>{note}</span>
          {status?.conflict && (
            <>
              <button
                type="button"
                class="btn btn--sm"
                data-testid="board-edit-keep-theirs"
                onClick={() => void live.current?.binding.resolveConflict("theirs")}
              >
                {t("board.edit.keepStored", "Keep the stored version")}
              </button>
              <button
                type="button"
                class="btn btn--sm"
                data-testid="board-edit-keep-mine"
                onClick={() => void live.current?.binding.resolveConflict("mine")}
              >
                {t("board.edit.keepMine", "Keep my text")}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
