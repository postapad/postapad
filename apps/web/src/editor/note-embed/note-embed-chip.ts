// A block note embed drawn as a one-line link ("show as links"): the other note's title, a click opens it. Same
// line range and reveal rule as the box (note-embed-extension.ts), so the source is still edited as text; the note
// text is never changed by drawing. DOM APIs only.
import { EditorView, WidgetType } from "@codemirror/view";
import { getNoteEmbedHost } from "./host";

export const NOTE_EMBED_CHIP_CLASS = "cm-noteembed-chip";

export class NoteEmbedChipWidget extends WidgetType {
  constructor(
    readonly id: string,
    readonly anchor: string | null,
    readonly source: string,
    readonly caption: string | null,
    readonly rootId: string | null,
  ) {
    super();
  }
  override eq(other: NoteEmbedChipWidget): boolean {
    return (
      other.id === this.id &&
      other.anchor === this.anchor &&
      other.source === this.source &&
      other.caption === this.caption &&
      other.rootId === this.rootId
    );
  }
  override get estimatedHeight(): number {
    return 28;
  }
  toDOM(view: EditorView): HTMLElement {
    const doc = view.dom.ownerDocument;
    const dom = doc.createElement("div");
    dom.className = NOTE_EMBED_CHIP_CLASS;
    dom.dataset.testid = "note-embed-chip";
    dom.dataset.noteId = this.id;
    dom.tabIndex = 0;
    dom.setAttribute("role", "link");
    const text = doc.createElement("span");
    text.className = "cm-noteembed-chip-text";
    text.textContent = this.caption ?? this.id;
    dom.append(text);
    dom.setAttribute("aria-label", this.caption ?? this.id);
    const open = (): void => getNoteEmbedHost()?.open(this.id, this.anchor);
    dom.addEventListener("mousedown", (e) => e.preventDefault()); // keep the editor's focus and selection
    dom.addEventListener("click", open);
    dom.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open();
      }
    });
    // The note's current title replaces the caption written in the link once it is known.
    const host = getNoteEmbedHost();
    void host?.load(this.source, this.rootId).then(
      (c) => {
        if (c.title !== null && dom.isConnected) {
          text.textContent = c.title;
          dom.setAttribute("aria-label", c.title);
        }
      },
      () => undefined,
    );
    return dom;
  }
  /** Clicks and keys on the chip are its own; the editor does not move its selection for them. */
  override ignoreEvent(): boolean {
    return true;
  }
}
