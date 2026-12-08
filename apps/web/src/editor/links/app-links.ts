// The app side of note links in the editor: which notes autocomplete offers, how a link is resolved for its chip, and
// the commands behind the toolbar button, the Insert menu, the palette and Alt+K (Cmd+Shift+K on a Mac). Everything that touches
// the notes store lives here, so the CodeMirror side stays free of it.
import type { LinkState, NoteLinkTarget } from "@postapad/core";
import type { LinkResolver } from "./link-resolver";
import { t } from "../../i18n";
import {
  allEntries,
  canWrite,
  createNote,
  createNoteForTitle,
  getEntry,
  groupOfOpenNote,
  resolveLink,
  selectedId,
} from "../../notes";
import type { EditorAdapter } from "../adapter";
import { splitForEditor } from "../note-split";
import type { NoteLinkCompleteOptions } from "./autocomplete";
import { normalizeQuery, rankCandidates } from "./candidates";
import { insertLinkEdit, quoteNoteBody, type LinkChoice } from "./link-edit";
import { isUlid } from "./link-texts";
import { insertNoteEmbedEdit, toggleEmbedEdit } from "../note-embed/note-embed-model";
import { showToast } from "../../shell/toast";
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

/**
 * The autocomplete list for `query`: matching notes, and (when the query names no note outside the Trash and the tab
 * can write) a last choice that creates a note with that title.
 */
export function linkCandidates(query: string): LinkChoice[] {
  const items = rankCandidates(
    allEntries(),
    query,
    COMPLETE_LIMIT,
    t("sidebar.untitled", "Untitled"),
    selectedId(),
  );
  const title = query.trim();
  const key = normalizeQuery(title);
  if (key === "" || !canWrite()) return items;
  if (allEntries().some((e) => e.trashedAt === null && e.titleKey === key)) return items;
  return [
    ...items,
    {
      id: "",
      create: true,
      title,
      label: t("link.complete.create", "Create note “{title}”", { title }),
    },
  ];
}

/** Options of the `[[` autocomplete list. */
export const linkCompleteOptions: NoteLinkCompleteOptions = {
  candidates: linkCandidates,
  emptyText: () => t("link.complete.empty", "No matching notes"),
  listLabel: () => t("link.complete.label", "Notes to link"),
  // The new note starts in the group of the open note and does not replace it in the editor.
  createNote: (title) => createNoteForTitle(title, { group: groupOfOpenNote(), open: false }),
};

/** Whether the link and quote commands can act on `ed`: a Markdown note that can be changed. */
export const canLink = (ed: EditorAdapter | null): ed is EditorAdapter =>
  ed !== null && !ed.isCodeMode();

/**
 * Link to a note: a picker opens, and the chosen note is linked at the caret (over the selection, whose words then
 * become the link's text). A composition is committed first, so the text being composed is not lost.
 */
export async function runInsertLink(ed: EditorAdapter, embed = false): Promise<void> {
  if (!canLink(ed)) return;
  if (ed.isComposing()) await ed.commitComposition();
  // The picker offers "show the note inline": the choice is then written as a note embed on a line of its own.
  const choice = await pickNote({ offerEmbed: true, embed });
  if (!choice) {
    ed.focus();
    return;
  }
  if (choice.embed === true) {
    ed.applyEdit(insertNoteEmbedEdit(ed.getLineView(), ed.getSelection(), choice));
    return;
  }
  ed.applyEdit(insertLinkEdit(ed.getLineView(), ed.getSelection(), choice));
}

/** The id of the one note a title names, for turning a title link into an embed. */
const idOfTitle = (title: string): string | null => {
  const found = resolveLink({ kind: "title", title });
  const key = found.keys[0];
  return found.state === "ok" && key !== undefined && isUlid(key) ? key : null;
};

/** Whether the caret is in a note link or a note embed that "Toggle link / embed" can switch. */
export function canToggleEmbed(ed: EditorAdapter | null): boolean {
  return canLink(ed) && toggleEmbedEdit(ed.getLineView(), ed.getSelection().to, idOfTitle) !== null;
}

/** Switch the note link at the caret to a note embed (shows the note inline) or the embed back to a link. */
export async function runToggleEmbed(ed: EditorAdapter): Promise<void> {
  if (!canLink(ed)) return;
  if (ed.isComposing()) await ed.commitComposition();
  const r = toggleEmbedEdit(ed.getLineView(), ed.getSelection().to, idOfTitle);
  if (!r) {
    showToast(t("embed.toggle.none", "The caret is not in a note link or an embedded note."));
    return;
  }
  ed.applyEdit(r.edit);
  if (r.toEmbed && !r.block)
    showToast(
      t(
        "embed.toggle.notBlock",
        "The note is shown inline only when the embed is alone on its line.",
      ),
      undefined,
      5000,
    );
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
