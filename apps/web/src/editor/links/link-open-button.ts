// The "Open" button beside a selected note-link chip (Formatted and Full modes). A single click on a chip selects it
// as an object (chip-objects.ts); while exactly that link is selected and the editor has focus, a small button next
// to the chip opens the linked note. A double click on the chip does the same without the button.
//
// The button lives in a CodeMirror layer, so it scrolls with the text and never changes the layout of the line.
// It only reads the selection; the text is never changed.
import type { EditorState, Extension } from "@codemirror/state";
import { layer, type EditorView, type LayerMarker } from "@codemirror/view";
import { chipExtents, type ChipExtent } from "../chip-model";
import { viewText } from "../doc-text";
import { linkAt, type LinkHit } from "../full/full-links";
import "./links.css";

export interface LinkOpenButtonOptions {
  /** Opens the link (the app opens the note). */
  open: (hit: LinkHit) => void;
  /** The button's text, in the UI language. */
  label: () => string;
  /** True while an IME composition runs in this editor. */
  composing: () => boolean;
}

/** The note-link chip that is selected as a whole (the selection is exactly its source text), if any. */
export function selectedLinkChip(state: EditorState): ChipExtent | undefined {
  const { ranges, main } = state.selection;
  if (ranges.length !== 1 || main.empty) return undefined;
  const slice = state.sliceDoc(main.from, main.to);
  if (!slice.startsWith("[[") || !slice.endsWith("]]")) return undefined;
  // Label names are not needed: only the link chips are looked for.
  return chipExtents(viewText(state), []).find(
    (c) => c.kind === "link" && c.from === main.from && c.to === main.to,
  );
}

/** What a note-link chip points at (a position strictly inside it is a link position). */
export function linkHitOfChip(state: EditorState, chip: ChipExtent): LinkHit | null {
  const hit = linkAt(state, chip.from + 1, false);
  return hit?.kind === "note" ? hit : null;
}

class OpenButtonMarker implements LayerMarker {
  constructor(
    readonly left: number,
    readonly top: number,
    readonly height: number,
    readonly text: string,
    readonly run: () => void,
  ) {}

  eq(other: OpenButtonMarker): boolean {
    return (
      other.left === this.left &&
      other.top === this.top &&
      other.height === this.height &&
      other.text === this.text
    );
  }

  draw(): HTMLElement {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "cm-link-open";
    b.tabIndex = -1; // the editor keeps the keyboard focus; Ctrl/Cmd+click and a double click also open
    b.dataset.testid = "link-open";
    b.addEventListener("mousedown", (e) => {
      // Keep the focus and the chip selection in the editor.
      e.preventDefault();
      e.stopPropagation();
    });
    b.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.run();
    });
    this.adjust(b);
    return b;
  }

  update(dom: HTMLElement, prev: OpenButtonMarker): boolean {
    if (!(prev instanceof OpenButtonMarker)) return false;
    // The click handler closes over the marker it was drawn for: draw again rather than reuse a stale one.
    if (prev.run !== this.run) return false;
    this.adjust(dom);
    return true;
  }

  private adjust(b: HTMLElement): void {
    b.textContent = `${this.text} →`;
    b.title = this.text;
    b.style.left = `${this.left}px`;
    b.style.top = `${this.top}px`;
    b.style.minHeight = `${this.height}px`;
  }
}

export function linkOpenButton(opts: LinkOpenButtonOptions): Extension {
  // One run function per hit, so an unchanged selection keeps the same button element.
  let last: { key: string; run: () => void } | null = null;
  const runFor = (view: EditorView, chip: ChipExtent): (() => void) => {
    const key = `${String(chip.from)}:${String(chip.to)}:${view.state.sliceDoc(chip.from, chip.to)}`;
    if (last?.key === key) return last.run;
    const run = () => {
      const now = selectedLinkChip(view.state);
      const hit = now ? linkHitOfChip(view.state, now) : null;
      if (hit) opts.open(hit);
    };
    last = { key, run };
    return run;
  };
  return layer({
    above: true,
    class: "cm-link-open-layer",
    update: (u) => u.selectionSet || u.docChanged || u.focusChanged || u.viewportChanged,
    mount(dom) {
      // The layer is hidden from assistive technology by default; this one holds a real button.
      dom.removeAttribute("aria-hidden");
    },
    markers(view) {
      if (!view.hasFocus || view.composing || opts.composing()) return [];
      const chip = selectedLinkChip(view.state);
      if (!chip || !linkHitOfChip(view.state, chip)) return [];
      const end = view.coordsAtPos(chip.to, -1);
      if (!end) return [];
      const box = view.scrollDOM.getBoundingClientRect();
      const left = box.left - view.scrollDOM.scrollLeft * view.scaleX;
      const top = box.top - view.scrollDOM.scrollTop * view.scaleY;
      return [
        new OpenButtonMarker(
          Math.round(end.right - left + 6),
          Math.round(end.top - top),
          Math.round(end.bottom - end.top),
          opts.label(),
          runFor(view, chip),
        ),
      ];
    },
  });
}
