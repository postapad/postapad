// The app side of note links in the editor: which notes autocomplete offers, how a link is resolved for its chip, and
// the commands behind the toolbar button, the Insert menu, the palette and Ctrl/Cmd+Shift+K. Everything that touches
// the notes store lives here, so the CodeMirror side stays free of it.
import type { LinkState, NoteLinkTarget } from "@postapad/core";
import type { LinkResolver } from "./link-resolver";
import { t } from "../../i18n";
import { allEntries, createNote, getEntry, resolveLink, selectedId } from "../../notes";
import type { EditorAdapter } from "../adapter";
import { splitForEditor } from "../note-split";
import type { NoteLinkCompleteOptions } from "./autocomplete";
import { rankCandidates } from "./candidates";
import { insertLinkEdit, quoteNoteBody } from "./link-edit";
import { pickNote } from "./picker-ui";

const COMPLETE_LIMIT = 8;

/** What a link points at, and (for an id link with no text) the title its chip shows. */
export const resolveLinkState: LinkResolver = Object.assign(
  (target: NoteLinkTarget): LinkState => resolveLink(target).state,
  {
    title: (target: NoteLinkTarget): string | null => {
      if (target.kind !== "id") return null;
      const e = getEntry(target.id.toUpperCase());
      return e && !e.untitled && e.title !== "" ? e.title : null;
    },
  },
);

/** Options of the `[[` autocomplete list. */
export const linkCompleteOptions: NoteLinkCompleteOptions = {
  candidates: (query) =>
    rankCandidates(
      allEntries(),
      query,
      COMPLETE_LIMIT,
      t("sidebar.untitled", "Untitled"),
      selectedId(),
    ),
  emptyText: () => t("link.complete.empty", "No matching notes"),
  listLabel: () => t("link.complete.label", "Notes to link"),
};

/** Whether the link and quote commands can act on `ed`: a Markdown note that can be changed. */
export const canLink = (ed: EditorAdapter | null): ed is EditorAdapter =>
  ed !== null && !ed.isCodeMode();

/**
 * Link to a note: a picker opens, and the chosen note is linked at the caret (over the selection, whose words then
 * become the link's text). A composition is committed first, so the text being composed is not lost.
 */
export async function runInsertLink(ed: EditorAdapter): Promise<void> {
  if (!canLink(ed)) return;
  if (ed.isComposing()) await ed.commitComposition();
  const choice = await pickNote();
  if (!choice) {
    ed.focus();
    return;
  }
  ed.applyEdit(insertLinkEdit(ed.getLineView(), ed.getSelection(), choice));
}

/** The text a quote would copy: the selected lines of the note body, without leading or trailing blank lines. */
export function quotableSelection(ed: EditorAdapter): string {
  const text = ed.getLineView();
  const { from, to } = ed.getSelection();
  const start = Math.max(from, splitForEditor(text).prefix.length);
  return to > start
    ? text
        .slice(start, to)
        .replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "")
        .trimEnd()
    : "";
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Quote and comment: the selected text, with a link to its note, goes into a new note with the caret in the empty
 * place for the comment (docs/FORMAT.md 6.3.2). The quoted note is not changed.
 */
export async function runQuoteSelection(ed: EditorAdapter): Promise<void> {
  if (!canLink(ed)) return;
  if (ed.isComposing()) await ed.commitComposition();
  const id = selectedId();
  const entry = id ? getEntry(id) : undefined;
  const quoted = quotableSelection(ed);
  if (!id || !entry || quoted === "") return;
  const newId = await createNote(quoteNoteBody(id, entry.untitled ? null : entry.title, quoted));
  // The editor shows the new note a moment later; put the caret after the quote when it does.
  for (let i = 0; i < 100; i++) {
    if (ed.getValue().includes(newId)) {
      ed.setSelection(ed.getLineView().length);
      ed.focus();
      return;
    }
    await wait(30);
  }
}
