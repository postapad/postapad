// "Edit inline" (settings `noteEmbedEdit`): a block note embed drawn as a frame holding an editor of the embedded note.
// The frame is a header (title, Open, Edit line) and the inner editor, which the app's factory mounts
// (inline-edit.ts). When the factory declines (the note is missing, in the Trash, the open note itself, already edited
// in another box here) the read-only box is drawn instead.
//
// Focus and IME: everything inside the frame belongs to the inner editor. The outer editor ignores its events
// (`ignoreEvent`), its DOM changes (widget content) and its selection; `eq` depends only on the embed itself, so the
// outer editor rebuilding its decorations (also while the inner one composes) keeps this DOM and the inner editor.
import { EditorView, WidgetType } from "@codemirror/view";
import { t } from "../../i18n";
import { getNoteEmbedHost } from "./host";
import { getInlineEditFactory, INLINE_EDIT_BODY_CLASS, type InlineEditMount } from "./inline-edit";
import { Box, NOTE_EMBED_CLASS } from "./note-embed-widget";

/** One drawn frame (one per widget DOM): an inner editor, or the read-only box as fallback. */
interface Drawn {
  destroy(): void;
}

const drawn = new WeakMap<HTMLElement, Drawn>();

function frame(
  view: EditorView,
  id: string,
  anchor: string | null,
  source: string,
  caption: string | null,
): { dom: HTMLElement; drawn: Drawn } {
  const doc = view.dom.ownerDocument;
  const wrap = doc.createElement("div");
  wrap.className = "cm-noteembed-editwrap";
  const box = doc.createElement("div");
  box.className = `${NOTE_EMBED_CLASS} cm-noteembed-edit`;
  box.dataset.testid = "note-embed-inline";
  box.dataset.noteId = id;
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", caption ?? id);

  const head = doc.createElement("div");
  head.className = "cm-noteembed-head";
  // Pressing a header button must not take the focus away first (the box would move under the pointer).
  head.addEventListener("mousedown", (e) => e.preventDefault());
  const title = doc.createElement("span");
  title.className = "cm-noteembed-title";
  title.textContent = caption ?? id;
  const status = doc.createElement("span");
  status.className = "cm-noteembed-status";
  status.setAttribute("role", "status");
  status.dataset.testid = "note-embed-edit-status";
  const button = (kind: string, label: string, run: () => void): HTMLButtonElement => {
    const b = doc.createElement("button");
    b.type = "button";
    b.className = `cm-noteembed-btn cm-noteembed-${kind}`;
    b.textContent = label;
    b.dataset.testid = `note-embed-${kind}`;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      run();
    });
    return b;
  };
  head.append(
    title,
    status,
    button("open", t("noteEmbed.open", "Open"), () => getNoteEmbedHost()?.open(id, anchor)),
    button("edit", t("noteEmbed.edit", "Edit line"), () => {
      // Shows the embed line as text in the outer editor (to change or remove the embed itself).
      let pos: number;
      try {
        pos = view.posAtDOM(wrap);
      } catch {
        return;
      }
      if (view.composing) return;
      view.focus();
      view.dispatch({ selection: { anchor: view.state.doc.lineAt(pos).to }, scrollIntoView: true });
    }),
  );
  const body = doc.createElement("div");
  body.className = INLINE_EDIT_BODY_CLASS;
  box.append(head, body);
  wrap.append(box);

  const mount: InlineEditMount | null =
    getInlineEditFactory()?.({ id, anchor, source, outer: view, body, status, title }) ?? null;
  if (mount) return { dom: wrap, drawn: mount };
  // Not editable here: the read-only box.
  const ro = new Box(view, id, anchor, source, caption);
  return { dom: ro.dom, drawn: ro };
}

export class NoteEmbedEditWidget extends WidgetType {
  constructor(
    readonly id: string,
    readonly anchor: string | null,
    readonly source: string,
    readonly caption: string | null,
    readonly rootId: string | null,
  ) {
    super();
  }
  override eq(other: NoteEmbedEditWidget): boolean {
    return (
      other.id === this.id &&
      other.anchor === this.anchor &&
      other.source === this.source &&
      other.caption === this.caption &&
      other.rootId === this.rootId
    );
  }
  override get estimatedHeight(): number {
    return 96;
  }
  toDOM(view: EditorView): HTMLElement {
    const f = frame(view, this.id, this.anchor, this.source, this.caption);
    drawn.set(f.dom, f.drawn);
    return f.dom;
  }
  override destroy(dom: HTMLElement): void {
    drawn.get(dom)?.destroy();
    drawn.delete(dom);
  }
  /** Keys, pointer and IME events inside the frame belong to the inner editor (or the box), never the outer one. */
  override ignoreEvent(): boolean {
    return true;
  }
}
