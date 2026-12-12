// "Edit inline" (settings `noteEmbedEdit`): the app side of a note embed drawn as an editor of the embedded note.
// The inner editor is the same editor as the note pane's (same mode, links, labels, typing keys) bound to the
// embedded note by its own NoteBinding: the same load, debounced save, pending mirror, revisions, `updated` stamp and
// edit lock as opening that note. Nothing typed there ever enters the note that holds the embed, and the outer
// editor's undo history never holds it (each editor has its own history).
//
// One writer per note in this window: a note already edited in another box here is drawn read-only (the first box
// keeps it). A box that goes away writes what it holds before it lets go; a new box for the same note waits for that
// write before it reads the note (explicit order, no timer).
import type { Ulid } from "@postapad/core";
import { NoteBinding, type BindingStatus } from "../editor/binding";
import type { CmEditor } from "../editor/cm-editor";
import { addInnerEditor } from "../editor/commands";
import { linkCompleteOptions } from "../editor/links/app-links";
import { openLink } from "../editor/open-link";
import type { InlineEditMount, InlineEditRequest } from "../editor/note-embed/inline-edit";
import { createTypingKeyHandler } from "../editor/typing-keys";
import { isMac } from "../commands/platform";
import { t } from "../i18n";
import { getLabelDefs, subscribeLabels } from "../labels/store";
import { getEntry, resolveLink, selectedId, subscribeNotes } from "../notes";
import { getSettings } from "../settings";
import { registerBeforeReload } from "../update";
import { postWindows } from "../windows/channel";

/** Notes edited in a box of this window now. */
const editing = new Set<string>();
/** Notes whose box went away and is still writing what it held. */
const settling = new Map<string, Promise<void>>();

/** The note a block embed's id points at, when it can be edited inline here; null otherwise. */
function editableTarget(rawId: string): string | null {
  const res = resolveLink({ kind: "id", id: rawId.toUpperCase() as Ulid });
  if (res.state !== "ok" || res.keys.length !== 1) return null;
  const id = res.keys[0]!.toUpperCase();
  if (id === selectedId()?.toUpperCase()) return null; // the open note itself: shown as a loop, never edited twice
  const entry = getEntry(id);
  if (entry?.trashedAt !== null) return null; // gone or in the Trash
  return id;
}

type Action = readonly [testid: string, label: string, run: () => void];

function showStatus(req: InlineEditRequest, text: string, actions: readonly Action[] = []): void {
  const doc = req.status.ownerDocument;
  const parts: Node[] = [doc.createTextNode(text)];
  for (const [testid, label, run] of actions) {
    const b = doc.createElement("button");
    b.type = "button";
    b.className = "cm-noteembed-btn";
    b.dataset.testid = testid;
    b.textContent = label;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      run();
    });
    parts.push(doc.createTextNode(" "), b);
  }
  req.status.replaceChildren(...parts);
}

/** The reason line for a binding status (the same reasons the note pane shows), or null. */
function statusLine(
  st: BindingStatus,
  id: string,
  b: NoteBinding,
): { text: string; actions: Action[] } | null {
  const takeOver: Action = [
    "note-embed-take-over",
    t("editor.takeOver", "Take over editing"),
    () => void b.takeOver(),
  ];
  if (st.conflict)
    return {
      text: t(
        "board.edit.conflict",
        "This note changed elsewhere while you edited it. Choose which version stays here; the other one is kept as a new note.",
      ),
      actions: [
        [
          "note-embed-keep-theirs",
          t("board.edit.keepStored", "Keep the stored version"),
          () => void b.resolveConflict("theirs"),
        ],
        [
          "note-embed-keep-mine",
          t("board.edit.keepMine", "Keep my text"),
          () => void b.resolveConflict("mine"),
        ],
      ],
    };
  if (st.readOnly === "other-window")
    return {
      text: t("editor.otherWindow", "This note is being edited in another window."),
      actions: [
        takeOver,
        [
          "note-embed-show-window",
          t("editor.showWindow", "Show that window"),
          () => postWindows({ type: "focus", noteId: id }),
        ],
      ],
    };
  if (st.readOnly === "moved")
    return { text: t("editor.moved", "Editing moved to another window."), actions: [takeOver] };
  if (st.takeoverFailed !== null && st.readOnly !== null)
    return {
      text: t("noteEmbed.edit.takeoverFailed", "Editing could not be taken over here."),
      actions: [takeOver],
    };
  if (st.missing === "notice")
    return {
      text: t("board.edit.missing", "This note is no longer in storage. Your text is kept."),
      actions: [],
    };
  if (st.saveFailed)
    return {
      text: t("board.edit.saveFailed", "Could not save. Your text is kept and saving is retried."),
      actions: [],
    };
  if (st.readOnly === "trashed")
    return {
      text: t("board.edit.trashed", "This note is in the Trash and cannot be edited."),
      actions: [],
    };
  if (st.readOnly === "format")
    return {
      text: t("board.edit.format", "This note is read-only: it is from a newer format."),
      actions: [],
    };
  return null;
}

/**
 * The factory installed by the editor pane (inline-edit.ts). Returns null when this embed cannot be edited here, and
 * the outer editor draws the read-only box instead.
 */
export function mountInlineEditor(req: InlineEditRequest): InlineEditMount | null {
  const id = editableTarget(req.id);
  if (id === null || editing.has(id)) return null;
  editing.add(id);
  const frame = req.body.parentElement;
  let destroyed = false;
  let ed: CmEditor | null = null;
  let binding: NoteBinding | null = null;
  const offs: (() => void)[] = [];
  const setState = (state: string) => {
    if (frame) frame.dataset.state = state;
  };
  setState("loading");

  const start = async (): Promise<void> => {
    // A box for this note that just went away writes first; this one reads after that.
    await settling.get(id);
    const { CmEditor: Editor } = await import("../editor/cm-editor");
    if (destroyed) return;
    const mode = getSettings().editorMode === "full" ? "full" : "formatted";
    const created = new Editor(req.body, {
      label: t("noteEmbed.edit.label", "Embedded note"),
      placeholder: t("editor.placeholder", "Start writing…"),
      mode,
      isMac,
      nested: true,
      linkComplete: linkCompleteOptions,
      onOpenLink: (hit) => {
        openLink(hit, { trail: true });
      },
      openLinkLabel: () => t("link.open", "Open"),
      onKeyDown: createTypingKeyHandler({
        mac: isMac,
        readOnly: () => binding?.getStatus().readOnly !== null,
      }),
    });
    ed = created;
    created.view.dom.dataset.testid = "note-embed-editor";
    if (req.anchor === null)
      created.setPrefixHidden(true); // the note's text only; frontmatter stays protected
    else created.setSection(req.anchor);
    // The first press in the box while the outer editor has the focus: the outer editor redraws its lines when it
    // loses the focus (the caret line's Markdown marks are hidden, a heading grows), which moves this box under the
    // pointer, so the press would land on another line. The caret is placed from where the press is now, then the
    // focus moves (the move happens after the position was taken).
    const firstPress = (e: MouseEvent): void => {
      if (e.button !== 0 || created.view.hasFocus || !req.outer.hasFocus) return;
      const pos = created.posAtCoords(e.clientX, e.clientY); // from the layout under the pointer
      if (pos === null) return;
      e.preventDefault();
      created.view.focus();
      created.view.dispatch({ selection: { anchor: pos }, userEvent: "select.pointer" });
    };
    req.body.addEventListener("mousedown", firstPress, true);
    offs.push(() => req.body.removeEventListener("mousedown", firstPress, true));
    created.setLabelDefs(getLabelDefs());
    offs.push(subscribeLabels(() => created.setLabelDefs(getLabelDefs())));
    offs.push(addInnerEditor(created));
    const b = new NoteBinding(created, { target: () => id });
    binding = b;
    offs.push(registerBeforeReload(() => b.flush()));
    const sync = (): void => {
      if (destroyed) return;
      const st = b.getStatus();
      const entry = getEntry(id);
      req.title.textContent = entry && !entry.untitled ? entry.title : req.title.textContent;
      if (st.id !== id || st.readOnly === "loading") {
        setState("loading");
        return;
      }
      if (req.anchor !== null && created.isCodeMode()) {
        // A code note has no sections (docs/FORMAT.md 6.6): nothing of it is shown or edited here.
        req.body.hidden = true;
        created.setReadOnly(true);
        setState("no-heading");
        showStatus(req, t("noteEmbed.reason.noHeading", "The heading was not found in the note."));
        return;
      }
      if (req.anchor !== null && !created.hasSection()) {
        setState("no-heading");
        showStatus(req, t("noteEmbed.reason.noHeading", "The heading was not found in the note."));
        return;
      }
      const line = statusLine(st, id, b);
      setState(st.readOnly === null ? "ready" : "readonly");
      if (frame) {
        if (st.readOnly === null) delete frame.dataset.readonly;
        else frame.dataset.readonly = st.readOnly;
      }
      if (line) showStatus(req, line.text, line.actions);
      else req.status.replaceChildren();
    };
    offs.push(b.subscribe(sync));
    offs.push(subscribeNotes(sync));
    offs.push(created.onChange(sync));
    sync();
    req.outer.requestMeasure();
  };
  void start().catch((err: unknown) => {
    console.warn("inline note editor could not start", err);
    if (!destroyed) {
      setState("failed");
      showStatus(req, t("noteEmbed.failed", "The note could not be read."));
    }
  });

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      editing.delete(id);
      offs.forEach((f) => f());
      const e = ed;
      const b = binding;
      if (!b) return;
      // What was typed is written, then the editor and the note's lock are released (never dropped).
      const done = (async () => {
        try {
          if (e?.isComposing()) await e.commitComposition();
          await b.flush();
        } catch (err) {
          console.warn("inline note editor: text kept for a retry", err);
        } finally {
          b.dispose();
          e?.destroy();
        }
      })();
      settling.set(id, done);
      void done.then(() => {
        if (settling.get(id) === done) settling.delete(id);
      });
    },
  };
}
