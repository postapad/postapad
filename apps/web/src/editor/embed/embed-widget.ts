// A block embed (docs/FORMAT.md §6.5) drawn as a box that shows the attached text file and edits it in place.
// DOM APIs only (createElement / textContent, never innerHTML).
//
// The box holds its own small CodeMirror editor over the attachment's text. That editor keeps the exact ending of every
// line break (doc-text.ts), so saving writes exactly the text that was read plus the user's edits: CRLF, lone CR, a
// BOM, a missing final newline and NFD stay as they were. The note text is never touched by an edit in the box.
//
// Saving: 400 ms after the last change, on blur, when the page is hidden or going away, and when the box is removed
// (mode switch, note switch). A debounced save never interrupts an IME composition (it waits); the urgent ones write
// what is there. A box that loads while a save of the same attachment is still running waits for it, so a mode switch
// never shows stale text. Another writer's change (another tab, another box of the same file) is loaded when this box
// has no unsaved edit.
import { EditorState } from "@codemirror/state";
import { EditorView, WidgetType, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, insertNewline } from "@codemirror/commands";
import {
  matchAttachment,
  parseNote,
  StorageError,
  type BlobInfo,
  type StorageBackend,
} from "@postapad/core";
import { t } from "../../i18n";
import { docText, documentFor } from "../doc-text";
import { decodeAttachmentText, encodeAttachmentText } from "./embed-model";
import { TEXT_WARN_BYTES } from "./embed-policy";

/** Class of the embed box; the editor's own key handling ignores keys typed inside one. */
export const EMBED_CLASS = "cm-embed";

/** A stored attachment shown as a chip. */
export interface ChipTarget {
  readonly noteId: string;
  /** The stored attachment name. */
  readonly name: string;
  readonly size: number;
}

/** Draws the chip of an attachment; `destroy` runs when the box goes away or shows something else. */
export type ChipRender = (
  doc: Document,
  file: ChipTarget,
  host: { backend(): StorageBackend | null },
) => { el: HTMLElement; destroy: () => void };

/**
 * Decides from the stored name, size and media type alone whether an attachment is a chip (no bytes are read).
 * `binary` is true when the box already read the file and found it is not UTF-8 text: always a chip then.
 */
export type ChipProvider = (
  name: string,
  size: number,
  type: string,
  binary: boolean,
) => ChipRender | null;

/** What the box needs from the app: the open note, its storage and the file chip. */
export interface EmbedHost {
  /** Id of the note open in the editor, or null. */
  noteId(): string | null;
  /** Storage, or null when it is not available. */
  backend(): StorageBackend | null;
  /** The chip renderer for this attachment, or null when the box should try to show it as text. */
  chipFor?(name: string, size: number, type: string, binary: boolean): ChipRender | null;
  /** The inline picture drawn under the chip of an image attachment, or null when there is none (or it is off). */
  previewFor?(name: string): ChipRender | null;
  /** Calls `fn` when the picture setting changes; returns the unsubscribe. */
  onPreviewChange?(fn: () => void): () => void;
}

/** Called by the box's remove button: removes the embed line at `pos` (the box's position) from the note. */
export type RemoveEmbed = (view: EditorView, pos: number) => void;

/** "1.5 MB" (binary megabytes, one decimal). */
const formatMegabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

const SAVE_DELAY_MS = 400;
const COMPOSING_RETRY_MS = 300;
const RETRY_MS = 3000;

/** Saves still running, per note id + attachment name: a box that loads waits for them. */
const pending = new Map<string, Promise<void>>();
const keyOf = (noteId: string, name: string) => `${noteId}\u0000${name}`;

type Status =
  "loading" | "ready" | "missing" | "binary" | "file" | "unavailable" | "saving" | "failed";

const STATUS_TEXT: Record<Status, () => string> = {
  loading: () => t("editor.embed.loading", "Loading…"),
  ready: () => "",
  saving: () => t("editor.embed.saving", "Saving…"),
  failed: () => t("editor.embed.saveFailed", "Not saved yet. Retrying…"),
  missing: () => t("editor.embed.missing", "This note has no attached file with this name."),
  binary: () => t("editor.embed.binary", "Not a text file: it cannot be shown here."),
  file: () => "",
  unavailable: () => t("editor.embed.unavailable", "Attached files are not available here."),
};

/** Controller of one box (one per widget DOM). */
class EmbedBox {
  readonly dom: HTMLElement;
  private readonly statusEl: HTMLElement;
  private readonly body: HTMLElement;
  private editor: EditorView | null = null;
  private noteId: string | null = null;
  /** The stored attachment name the embed resolved to. */
  private stored: string | null = null;
  private type = "";
  private size = 0;
  private chip: { destroy: () => void } | null = null;
  private preview: { destroy: () => void } | null = null;
  /** Text as last read or written. */
  private saved = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writing: Promise<void> | null = null;
  private destroyed = false;
  private isDestroyed(): boolean {
    return this.destroyed;
  }
  private readonly offs: (() => void)[] = [];

  constructor(
    private readonly outer: EditorView,
    private readonly name: string,
    private readonly editable: boolean,
    private readonly host: EmbedHost,
    private readonly remove: RemoveEmbed,
  ) {
    const doc = outer.dom.ownerDocument;
    this.dom = doc.createElement("div");
    this.dom.className = EMBED_CLASS;
    this.dom.setAttribute("role", "group");
    this.dom.setAttribute("aria-label", t("editor.embed.label", "Attached file {name}", { name }));
    this.dom.dataset.testid = "embed";
    this.dom.dataset.name = name;

    const head = doc.createElement("div");
    head.className = "cm-embed-head";
    const title = doc.createElement("span");
    title.className = "cm-embed-name";
    title.textContent = name;
    this.statusEl = doc.createElement("span");
    this.statusEl.className = "cm-embed-status";
    this.statusEl.setAttribute("aria-live", "polite");
    head.append(title, this.statusEl);
    if (editable) {
      const rm = doc.createElement("button");
      rm.type = "button";
      rm.className = "btn btn--ghost btn--sm cm-embed-remove";
      rm.textContent = "×";
      const label = t("editor.embed.remove", "Remove from note (the file is kept)");
      rm.setAttribute("aria-label", label);
      rm.title = label;
      rm.dataset.testid = "embed-remove";
      rm.addEventListener("mousedown", (e) => e.preventDefault());
      rm.addEventListener("click", () => {
        void this.flush(true);
        this.remove(this.outer, this.outer.posAtDOM(this.dom));
      });
      head.append(rm);
    }
    this.body = doc.createElement("div");
    this.body.className = "cm-embed-body";
    this.dom.append(head, this.body);
    this.setStatus("loading");

    const win = doc.defaultView;
    if (win) {
      const hide = () => void this.flush(true);
      const vis = () => doc.visibilityState === "hidden" && hide();
      win.addEventListener("pagehide", hide);
      doc.addEventListener("visibilitychange", vis);
      this.offs.push(() => {
        win.removeEventListener("pagehide", hide);
        doc.removeEventListener("visibilitychange", vis);
      });
    }
    const offPreview = host.onPreviewChange?.(() => {
      if (!this.destroyed && this.chip) void this.load();
    });
    if (offPreview) this.offs.push(offPreview);
    void this.load();
  }

  private setStatus(s: Status): void {
    this.dom.dataset.state = s;
    this.statusEl.textContent =
      s === "ready" && this.size >= TEXT_WARN_BYTES
        ? t("editor.embed.large", "Large file ({size}): editing may be slow.", {
            size: formatMegabytes(this.size),
          })
        : STATUS_TEXT[s]();
  }

  /** The id of the note this box belongs to: the open note, when the editor shows that note. */
  private resolveNote(): string | null {
    const id = this.host.noteId();
    const own = parseNote(docText(this.outer.state)).id;
    return id !== null && own !== null && own.toUpperCase() === id.toUpperCase() ? id : null;
  }

  private async load(): Promise<void> {
    const backend = this.host.backend();
    const id = this.resolveNote();
    if (!backend || !backend.capabilities.blobs || id === null) {
      this.setStatus("unavailable");
      return;
    }
    this.noteId = id;
    this.watch(backend, id);
    try {
      const infos = await backend.listBlobs(id);
      if (this.destroyed) return;
      const stored = matchAttachment(
        this.name,
        infos.map((i) => i.name),
      );
      if (stored === null) {
        this.stored = null;
        this.setStatus("missing");
        return;
      }
      const info = infos.find((i: BlobInfo) => i.name === stored)!;
      this.type = info.type;
      this.size = info.size;
      // Binary files, SVG / HTML and big files are told apart by name, size and type: their bytes are not read.
      const render = this.host.chipFor?.(stored, info.size, info.type, false) ?? null;
      if (render) {
        this.stored = stored;
        this.showChip(render, id, stored);
        return;
      }
      await pending.get(keyOf(id, stored));
      const bytes = await backend.getBlob(id, stored);
      if (this.isDestroyed()) return;
      const text = decodeAttachmentText(bytes);
      if (text === null) {
        const binary = this.host.chipFor?.(stored, info.size, info.type, true) ?? null;
        if (!binary) {
          this.setStatus("binary");
          return;
        }
        this.stored = stored;
        this.showChip(binary, id, stored);
        return;
      }
      this.stored = stored;
      this.clearChip();
      this.show(text);
    } catch (err) {
      if (this.destroyed) return;
      if (err instanceof StorageError && err.code === "not-found") {
        this.setStatus("missing");
        return;
      }
      console.warn("embed: could not read the attachment", err);
      this.setStatus("unavailable");
    }
  }

  /** Replaces whatever the box shows with the file chip. */
  private showChip(render: ChipRender, id: string, stored: string): void {
    this.dropEditor();
    this.clearChip();
    const doc = this.dom.ownerDocument;
    const file = { noteId: id, name: stored, size: this.size };
    const backendOf = { backend: () => this.host.backend() };
    const chip = render(doc, file, backendOf);
    this.body.replaceChildren(chip.el);
    this.chip = chip;
    const shot = this.host.previewFor?.(stored)?.(doc, file, backendOf);
    if (shot) {
      this.body.append(shot.el);
      this.preview = shot;
    }
    this.setStatus("file");
  }

  private clearChip(): void {
    this.preview?.destroy();
    this.preview = null;
    if (!this.chip) return;
    this.chip.destroy();
    this.chip = null;
    this.body.replaceChildren();
  }

  /** Removes the text editor (after writing it) when the file turned into a chip. */
  private dropEditor(): void {
    if (!this.editor) return;
    this.editor.destroy();
    this.editor = null;
    this.saved = "";
  }

  /** Reload when another writer changed this attachment and this box has no unsaved edit. */
  private watch(backend: StorageBackend, id: string): void {
    const off = backend.watch((e) => {
      if (e.kind !== "blob" || e.noteId.toUpperCase() !== id.toUpperCase()) return;
      if (matchAttachment(this.name, [e.name]) === null) return;
      if (this.timer !== null || this.writing !== null) return;
      if (this.editor && docText(this.editor.state) !== this.saved) return;
      void this.load();
    });
    this.offs.push(off);
  }

  private show(text: string): void {
    this.saved = text;
    this.setStatus("ready");
    if (this.editor) {
      if (docText(this.editor.state) !== text) this.editor.setState(this.makeState(text));
      return;
    }
    this.editor = new EditorView({ parent: this.body, state: this.makeState(text) });
  }

  private makeState(text: string): EditorState {
    const { doc, extension } = documentFor(text);
    const exitUp = (v: EditorView) => this.exit(v, "up");
    const exitDown = (v: EditorView) => this.exit(v, "down");
    return EditorState.create({
      doc,
      extensions: [
        extension, // exact line endings
        history(),
        keymap.of([
          { key: "Enter", run: insertNewline, shift: insertNewline }, // no auto-indent: only what is typed
          { key: "Escape", run: (v) => this.exit(v, "down", true) },
          { key: "ArrowUp", run: exitUp },
          { key: "ArrowDown", run: exitDown },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.lineWrapping,
        EditorState.readOnly.of(!this.editable),
        EditorView.editable.of(this.editable),
        EditorView.contentAttributes.of({
          "aria-label": t("editor.embed.text", "Text of {name}", { name: this.name }),
          "aria-multiline": "true",
          spellcheck: "false",
          autocorrect: "off",
          autocapitalize: "off",
        }),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) this.schedule(SAVE_DELAY_MS);
          if (u.focusChanged && !u.view.hasFocus) void this.flush(false);
        }),
      ],
    });
  }

  /**
   * Leaves the box for the note editor: Escape always, ArrowUp / ArrowDown only from the first / last line. The caret
   * goes to the line before / after the box.
   */
  private exit(v: EditorView, dir: "up" | "down", always = false): boolean {
    const sel = v.state.selection.main;
    if (!always) {
      if (!sel.empty || v.composing) return false;
      // Only from the first / last visual row of the text.
      const edge = dir === "up" ? 0 : v.state.doc.length;
      const here = v.coordsAtPos(sel.head);
      const there = v.coordsAtPos(edge);
      if (!here || !there || Math.abs(here.top - there.top) > 2) return false;
    }
    const pos = this.outer.posAtDOM(this.dom);
    const doc = this.outer.state.doc;
    const at =
      dir === "up"
        ? Math.max(0, doc.lineAt(pos).from - 1)
        : Math.min(doc.length, doc.lineAt(pos).to + 1);
    this.outer.focus();
    this.outer.dispatch({ selection: { anchor: Math.min(at, doc.length) }, scrollIntoView: true });
    return true;
  }

  /** Focus the box's editor, caret at the start or the end. */
  focus(at: "start" | "end"): boolean {
    if (!this.editor) return false;
    this.editor.focus();
    const len = this.editor.state.doc.length;
    this.editor.dispatch({ selection: { anchor: at === "start" ? 0 : len }, scrollIntoView: true });
    return true;
  }

  private schedule(ms: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush(false);
    }, ms);
  }

  /** The box's current text (after the box was removed: its last text), or null before it was shown. */
  private current(): string | null {
    return this.editor ? docText(this.editor.state) : this.last;
  }
  private last: string | null = null;

  /** Writes the edited text, after any write still running. `urgent`: now, even during a composition. */
  flush(urgent: boolean): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const id = this.noteId;
    const name = this.stored;
    if (id === null || name === null || !this.editable || this.current() === null) {
      return Promise.resolve();
    }
    if (!urgent && this.editor?.composing) {
      this.schedule(COMPOSING_RETRY_MS);
      return Promise.resolve();
    }
    const key = keyOf(id, name);
    const run = this.chain.then(() => this.write(id, name));
    this.chain = run;
    this.writing = run;
    pending.set(key, run);
    void run.then(() => {
      if (this.writing === run) this.writing = null;
      if (pending.get(key) === run) pending.delete(key);
    });
    return run;
  }
  private chain: Promise<void> = Promise.resolve();

  private async write(id: string, name: string): Promise<void> {
    const text = this.current();
    const backend = this.host.backend();
    if (text === null || text === this.saved || !backend) return;
    if (!this.destroyed) this.setStatus("saving");
    try {
      await backend.putBlob(id, name, encodeAttachmentText(text), { type: this.type });
      this.saved = text;
      if (!this.destroyed) this.setStatus("ready");
    } catch (err) {
      console.warn("embed: could not save the attachment", err);
      if (!this.destroyed) {
        this.setStatus("failed");
        this.schedule(RETRY_MS);
      }
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    if (this.editor) this.last = docText(this.editor.state);
    void this.flush(true);
    this.destroyed = true;
    this.offs.forEach((f) => f());
    this.preview?.destroy();
    this.chip?.destroy();
    this.editor?.destroy();
    this.editor = null;
  }
}

const boxes = new WeakMap<HTMLElement, EmbedBox>();

/** The box drawn for a block embed. Equal widgets keep their DOM (and their editor) across decoration rebuilds. */
export class EmbedWidget extends WidgetType {
  constructor(
    readonly name: string,
    readonly writable: boolean,
    private readonly host: EmbedHost,
    private readonly remove: RemoveEmbed,
  ) {
    super();
  }

  override eq(other: EmbedWidget): boolean {
    return other.name === this.name && other.writable === this.writable;
  }

  toDOM(view: EditorView): HTMLElement {
    const box = new EmbedBox(view, this.name, this.writable, this.host, this.remove);
    boxes.set(box.dom, box);
    return box.dom;
  }

  override get estimatedHeight(): number {
    return 96;
  }

  override ignoreEvent(): boolean {
    return true;
  }

  override destroy(dom: HTMLElement): void {
    boxes.get(dom)?.destroy();
    boxes.delete(dom);
  }
}

/** Focus the box of the block embed drawn at `pos` in `view` (keyboard entry from the note). */
export function focusEmbedAt(view: EditorView, pos: number, at: "start" | "end"): boolean {
  for (const el of Array.from(view.dom.querySelectorAll<HTMLElement>(`.${EMBED_CLASS}`))) {
    try {
      if (view.posAtDOM(el) === pos) return boxes.get(el)?.focus(at) ?? false;
    } catch {
      // not in this view
    }
  }
  return false;
}

/** Writes every unsaved box of `view` now (before a mode switch or a note switch removes them). */
export function flushEmbeds(view: EditorView): Promise<void> {
  const els = Array.from(view.dom.querySelectorAll<HTMLElement>(`.${EMBED_CLASS}`));
  return Promise.all(els.map((el) => boxes.get(el)?.flush(true) ?? Promise.resolve())).then(
    () => undefined,
  );
}
