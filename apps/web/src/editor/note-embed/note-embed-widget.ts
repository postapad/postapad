// A block note embed (docs/FORMAT.md 6.6) drawn as a read-only box: a thin header (the note's title, a reason when the
// content is not shown, Open / Edit / Show as link) and the embedded content drawn by the shared renderer. DOM APIs
// only. The note text is never changed by drawing; the buttons are user actions, each one undo step.
//
// The box redraws itself when a note it depends on changes (the host reports it) without rebuilding any editor
// decoration. Content loads asynchronously and a result is dropped when a newer load started (the order is a
// generation number, not a timer).
import { isolateHistory } from "@codemirror/commands";
import { EditorView, WidgetType } from "@codemirror/view";
import type { EmbedSkipReason } from "@postapad/core";
import { t } from "../../i18n";
import { buildDom } from "../../render/dom";
import { markdownToTree } from "../../render/tree";
import { getNoteEmbedHost, type EmbedContent } from "./host";

export const NOTE_EMBED_CLASS = "cm-noteembed";

const REASON_TEXT: Record<EmbedSkipReason, () => string> = {
  missing: () => t("noteEmbed.reason.missing", "This note was not found."),
  trashed: () => t("noteEmbed.reason.trashed", "This note is in the Trash."),
  ambiguous: () => t("noteEmbed.reason.ambiguous", "More than one note has this id."),
  "no-heading": () => t("noteEmbed.reason.noHeading", "The heading was not found in the note."),
  loop: () => t("noteEmbed.reason.loop", "Not shown: it would show a note inside itself."),
  "too-deep": () =>
    t("noteEmbed.reason.tooDeep", "Not shown: embedded notes are nested too deeply."),
  "too-many": () => t("noteEmbed.reason.tooMany", "Not shown: this note embeds too many notes."),
};

/** One drawn box (one per widget DOM). Also the fallback of an inline editor that cannot edit its note. */
export class Box {
  readonly dom: HTMLElement;
  private readonly title: HTMLElement;
  private readonly status: HTMLElement;
  private readonly body: HTMLElement;
  private generation = 0;
  private deps: ReadonlyMap<string, string> | null = null;
  private markdown = "";
  private busy = false;
  private off: (() => void) | null = null;
  private destroyed = false;

  constructor(
    private readonly view: EditorView,
    private readonly id: string,
    private readonly anchor: string | null,
    private readonly source: string,
    private readonly caption: string | null,
  ) {
    const doc = view.dom.ownerDocument;
    this.dom = doc.createElement("div");
    this.dom.className = NOTE_EMBED_CLASS;
    this.dom.dataset.state = "loading";
    this.dom.dataset.testid = "note-embed";
    this.dom.dataset.noteId = id;
    this.dom.tabIndex = 0;
    this.dom.setAttribute("role", "group");

    const head = doc.createElement("div");
    head.className = "cm-noteembed-head";
    this.title = doc.createElement("span");
    this.title.className = "cm-noteembed-title";
    this.title.textContent = caption ?? id;
    this.status = doc.createElement("span");
    this.status.className = "cm-noteembed-status";
    head.append(this.title, this.status);
    head.append(
      this.button("open", t("noteEmbed.open", "Open"), () => this.open()),
      this.button("edit", t("noteEmbed.edit", "Edit line"), () => this.editLine()),
      this.button("unembed", t("noteEmbed.showAsLink", "Show as link"), () => this.showAsLink()),
    );
    this.body = doc.createElement("div");
    this.body.className = "cm-noteembed-body pr-doc";
    this.dom.append(head, this.body);
    this.dom.setAttribute("aria-label", caption ?? id);

    // Pressing in the box must not take the focus from the editor: the editor redraws its lines when it loses focus
    // (the caret line shows its Markdown marks, the others hide them), the box moves, and the release lands beside
    // the button or checkbox that was pressed, so the click is lost.
    this.dom.addEventListener("mousedown", (e) => e.preventDefault());
    this.dom.addEventListener("click", () => this.open());
    this.dom.addEventListener("keydown", (e) => {
      if (e.target !== this.dom) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.open();
      } else if (e.key === "Backspace" || e.key === "Delete") {
        // Never delete the embed from the box: show its source first, then it is edited as text.
        e.preventDefault();
        this.editLine();
      }
    });
    const host = getNoteEmbedHost();
    this.off =
      host?.subscribe(() => {
        if (this.deps && host.changed(this.deps)) void this.load();
      }) ?? null;
    void this.load();
  }

  private button(kind: string, label: string, run: () => void): HTMLButtonElement {
    const b = this.view.dom.ownerDocument.createElement("button");
    b.type = "button";
    b.className = `cm-noteembed-btn cm-noteembed-${kind}`;
    b.textContent = label;
    b.dataset.testid = `note-embed-${kind}`;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      run();
    });
    return b;
  }

  private open(): void {
    getNoteEmbedHost()?.open(this.id, this.anchor);
  }

  /** Where the embed line starts in the document now. */
  private pos(): number | null {
    try {
      return this.view.posAtDOM(this.dom);
    } catch {
      return null;
    }
  }

  private editLine(): void {
    const pos = this.pos();
    if (pos === null || this.view.composing) return;
    this.view.focus();
    const line = this.view.state.doc.lineAt(pos);
    this.view.dispatch({ selection: { anchor: line.to }, scrollIntoView: true });
  }

  /** Removes the `!`: the embed becomes a link, one undo step. */
  private showAsLink(): void {
    const pos = this.pos();
    if (pos === null || this.view.composing || this.view.state.readOnly) return;
    const line = this.view.state.doc.lineAt(pos);
    const at = line.from + line.text.indexOf("!");
    if (at < line.from || this.view.state.doc.sliceString(at, at + 3) !== "![[") return;
    this.view.dispatch({
      changes: { from: at, to: at + 1 },
      annotations: isolateHistory.of("full"),
      userEvent: "delete",
    });
    this.view.focus();
  }

  /** A checkbox or label clicked inside the box: written to the note it came from, the box redraws on the change. */
  private async toggle(kind: "task" | "label", target: EventTarget | null): Promise<void> {
    const host = getNoteEmbedHost();
    if (!host || !this.deps || this.busy || !(target instanceof Element)) return;
    const cls = kind === "task" ? ".pr-check" : ".pr-label";
    const item = target.closest(cls);
    if (!item) return;
    const ordinal = [...this.body.querySelectorAll(cls)].indexOf(item);
    if (ordinal < 0) return;
    this.busy = true;
    try {
      const message = await host.toggle(
        kind,
        ordinal,
        { markdown: this.markdown, deps: this.deps },
        this.source,
      );
      if (message !== null && !this.destroyed) {
        this.dom.dataset.toggleError = "1";
        this.status.textContent = message;
      } else delete this.dom.dataset.toggleError;
    } finally {
      this.busy = false;
    }
  }

  /** Loads and draws the content; the newest call wins. */
  async load(): Promise<void> {
    const host = getNoteEmbedHost();
    if (!host) return;
    const mine = ++this.generation;
    let content: EmbedContent;
    try {
      content = await host.load(this.source, host.rootId());
    } catch {
      if (mine !== this.generation || this.destroyed) return;
      this.dom.dataset.state = "failed";
      this.status.textContent = t("noteEmbed.failed", "The note could not be read.");
      return;
    }
    if (mine !== this.generation || this.destroyed) return;
    this.deps = content.deps;
    this.markdown = content.markdown;
    this.title.textContent = content.title ?? this.caption ?? this.id;
    this.body.replaceChildren();
    if (content.reason !== null) {
      this.dom.dataset.state = content.reason;
      this.status.textContent = REASON_TEXT[content.reason]();
    } else {
      this.dom.dataset.state = "ready";
      this.status.textContent = "";
      const doc = this.view.dom.ownerDocument;
      this.body.appendChild(
        buildDom(doc, markdownToTree(content.markdown, host.renderOptions(true)), {
          onAction: (a, ev) => {
            if (a.kind === "task" || a.kind === "label") void this.toggle(a.kind, ev.target);
            else host.onAction(a, ev);
          },
        }),
      );
      if (content.markdown.trim() === "") {
        this.status.textContent = t("noteEmbed.empty", "This note is empty.");
      }
    }
    this.view.requestMeasure();
  }

  destroy(): void {
    this.destroyed = true;
    this.generation++;
    this.off?.();
    this.off = null;
  }
}

const boxes = new WeakMap<HTMLElement, Box>();

export class NoteEmbedWidget extends WidgetType {
  constructor(
    readonly id: string,
    readonly anchor: string | null,
    readonly source: string,
    readonly caption: string | null,
    readonly rootId: string | null,
  ) {
    super();
  }
  override eq(other: NoteEmbedWidget): boolean {
    return (
      other.id === this.id &&
      other.anchor === this.anchor &&
      other.source === this.source &&
      other.caption === this.caption &&
      other.rootId === this.rootId
    );
  }
  override get estimatedHeight(): number {
    return 72;
  }
  toDOM(view: EditorView): HTMLElement {
    const box = new Box(view, this.id, this.anchor, this.source, this.caption);
    boxes.set(box.dom, box);
    return box.dom;
  }
  override destroy(dom: HTMLElement): void {
    boxes.get(dom)?.destroy();
    boxes.delete(dom);
  }
  /** Clicks and keys inside the box are the box's own; the editor does not move its selection for them. */
  override ignoreEvent(): boolean {
    return true;
  }
}
