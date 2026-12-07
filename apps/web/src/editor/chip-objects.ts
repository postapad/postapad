// Label chips and note-link chips behave as objects (Formatted and Full modes):
//   * a single click selects the whole chip (its exact source text: `[label]`, `~~[label]~~` with its resolve stamp,
//     `[[ID|text]]`); the chip stays drawn as a chip while it is selected;
//   * dragging a selected chip moves that text to the drop position as one undo step; Alt+Shift+Left / Right moves
//     a selected chip by a word;
//   * a double click on a label chip puts the caret in its name; Esc, or a click outside the chip, leaves that editing
//     (Esc selects the chip again);
//   * a double click on a note-link chip opens the linked note (when the editor was given `openLink`); while the
//     chip is selected an "Open" button sits beside it (links/link-open-button.ts). Its display text is still edited
//     with the keyboard: the arrow keys enter it, and Formatted mode then shows the link's source.
// Ctrl/Cmd+click, Shift and Alt clicks are left alone (opening a link, extending a selection), and nothing here runs
// during an IME composition. The text changes only by the move of the span (chip-model.ts).
import { EditorSelection, Prec, type Extension } from "@codemirror/state";
import { EditorView, ViewPlugin, keymap } from "@codemirror/view";
import { labelDefsOf } from "./cm-extensions";
import { viewText } from "./doc-text";
import {
  chipAt,
  chipExtents,
  inChipText,
  moveChip,
  snapDrop,
  type ChipExtent,
  type ChipMove,
} from "./chip-model";
import { TABLE_CELL_CLASS, TABLE_WRAP_CLASS } from "./full/table-widget";
import { linkHitOfChip, linkOpenButton } from "./links/link-open-button";
import type { LinkHit } from "./full/full-links";
import "./chip-objects.css";

export interface ChipObjectsOptions {
  /** True while an IME composition runs in this editor. */
  composing: () => boolean;
  /** True while something else owns Esc (the `[[` note list). */
  blocked?: () => boolean;
  /** Opens a note link: a double click on a link chip, or the "Open" button beside a selected one. */
  openLink?: (hit: LinkHit) => void;
  /** The "Open" button's text, in the UI language. */
  openLabel?: () => string;
}

const CHIP_SELECTOR = ".cm-md-label, .cm-md-notelink";
const DRAG_PX = 4;

const namesOf = (view: EditorView): string[] => labelDefsOf(view.state).map((d) => d.name);

function chipsOf(view: EditorView): { text: string; chips: ChipExtent[] } {
  const text = viewText(view.state);
  return { text, chips: chipExtents(text, namesOf(view)) };
}

function selectChip(view: EditorView, chip: ChipExtent): void {
  view.dispatch({
    selection: EditorSelection.single(chip.from, chip.to),
    userEvent: "select.pointer",
  });
}

function applyMove(view: EditorView, move: ChipMove): void {
  view.dispatch({
    changes: move.changes,
    selection: EditorSelection.single(move.selFrom, move.selTo),
    userEvent: "move.chip",
    scrollIntoView: true,
  });
}

interface Drag {
  chip: ChipExtent;
  x: number;
  y: number;
  active: boolean;
  pos: number | null;
}

class ChipObjects {
  private drag: Drag | null = null;
  private marker: HTMLElement | null = null;
  private readonly doc: Document;

  constructor(
    private readonly view: EditorView,
    private readonly opts: ChipObjectsOptions,
  ) {
    this.doc = view.dom.ownerDocument;
  }

  /** The mousedown on a chip: select it (or place the caret in it on a double click) and arm a possible drag. */
  down(e: MouseEvent): boolean {
    const view = this.view;
    const target = e.target;
    if (
      e.button !== 0 ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.altKey ||
      view.composing ||
      this.opts.composing() ||
      !(target instanceof Element)
    )
      return false;
    const el = target.closest(CHIP_SELECTOR);
    if (!el || !view.contentDOM.contains(el)) return false;
    if (target.closest(`.${TABLE_CELL_CLASS}, .${TABLE_WRAP_CLASS}`)) return false;
    const { chips } = chipsOf(view);
    const chip = chipAt(chips, view.posAtDOM(el));
    if (!chip) return false;
    const sel = view.state.selection.main;
    if (e.detail >= 2) {
      if (chip.kind === "link" && this.opts.openLink) {
        const hit = linkHitOfChip(view.state, chip);
        if (!hit) return false;
        e.preventDefault();
        this.disarm();
        this.opts.openLink(hit);
        return true;
      }
      if (chip.innerFrom < 0) return false;
      const at = view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
      const pos = Math.min(Math.max(at, chip.innerFrom), chip.innerTo);
      e.preventDefault();
      view.focus();
      view.dispatch({ selection: EditorSelection.cursor(pos), userEvent: "select.pointer" });
      return true;
    }
    // Already editing the chip's text: a click is an ordinary click.
    const whole = sel.from === chip.from && sel.to === chip.to;
    if (!whole && inChipText(chip, sel.from, sel.to)) return false;
    e.preventDefault();
    view.focus();
    if (!whole) selectChip(view, chip);
    if (!view.state.readOnly)
      this.arm({ chip, x: e.clientX, y: e.clientY, active: false, pos: null });
    return true;
  }

  private arm(drag: Drag): void {
    this.disarm();
    this.drag = drag;
    this.doc.addEventListener("mousemove", this.onMove, true);
    this.doc.addEventListener("mouseup", this.onUp, true);
    this.doc.addEventListener("keydown", this.onKey, true);
  }

  private disarm(): void {
    this.doc.removeEventListener("mousemove", this.onMove, true);
    this.doc.removeEventListener("mouseup", this.onUp, true);
    this.doc.removeEventListener("keydown", this.onKey, true);
    this.marker?.remove();
    this.marker = null;
    this.view.dom.classList.remove("cm-chip-dragging");
    this.drag = null;
  }

  private inside(e: MouseEvent): boolean {
    const r = this.view.dom.getBoundingClientRect();
    return (
      e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom
    );
  }

  private dropPos(e: MouseEvent, chips: readonly ChipExtent[]): number | null {
    if (!this.inside(e)) return null;
    const at = this.view.posAtCoords({ x: e.clientX, y: e.clientY }, false);
    return snapDrop(chips, at);
  }

  private readonly onMove = (e: MouseEvent): void => {
    const d = this.drag;
    if (!d) return;
    if (!d.active) {
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_PX) return;
      d.active = true;
      this.view.dom.classList.add("cm-chip-dragging");
    }
    e.preventDefault();
    const { chips } = chipsOf(this.view);
    const pos = this.dropPos(e, chips);
    d.pos = pos !== null && !(pos >= d.chip.from && pos <= d.chip.to) ? pos : null;
    this.showMarker(d.pos);
  };

  private showMarker(pos: number | null): void {
    const coords = pos === null ? null : this.view.coordsAtPos(pos);
    if (!coords) {
      this.marker?.remove();
      this.marker = null;
      return;
    }
    if (!this.marker) {
      this.marker = this.doc.createElement("div");
      this.marker.className = "cm-chip-drop";
      this.view.dom.appendChild(this.marker);
    }
    const box = this.view.dom.getBoundingClientRect();
    this.marker.style.left = `${coords.left - box.left}px`;
    this.marker.style.top = `${coords.top - box.top}px`;
    this.marker.style.height = `${coords.bottom - coords.top}px`;
  }

  private readonly onUp = (e: MouseEvent): void => {
    const d = this.drag;
    this.disarm();
    if (!d?.active) return;
    e.preventDefault();
    const { text, chips } = chipsOf(this.view);
    const pos = this.dropPos(e, chips);
    if (pos === null) return;
    const chip = chips.find((c) => c.from === d.chip.from && c.to === d.chip.to);
    const move = chip ? moveChip(text, namesOf(this.view), chip, pos) : null;
    if (move) applyMove(this.view, move);
  };

  private readonly onKey = (e: KeyboardEvent): void => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    this.disarm();
  };

  destroy(): void {
    this.disarm();
  }
}

/** Move the selected chip by a word. True whenever a chip is selected (so the key never extends the selection). */
function moveByWord(opts: ChipObjectsOptions, dir: "left" | "right") {
  return (view: EditorView): boolean => {
    const sel = view.state.selection.main;
    if (sel.empty || view.composing || opts.composing()) return false;
    const { text, chips } = chipsOf(view);
    const chip = chips.find((c) => c.from === sel.from && c.to === sel.to);
    if (!chip) return false;
    if (view.state.readOnly) return true;
    const edge = dir === "right" ? chip.to : chip.from;
    const next = view.moveByGroup(EditorSelection.cursor(edge), dir === "right").head;
    const pos = snapDrop(chips, next, dir);
    const move = pos === edge ? null : moveChip(text, namesOf(view), chip, pos);
    if (move) applyMove(view, move);
    return true;
  };
}

/** The caret or selection is inside a chip's text (editing it, the chip not selected as a whole). */
export function isEditingChip(view: EditorView): boolean {
  const sel = view.state.selection.main;
  return chipsOf(view).chips.some(
    (c) => inChipText(c, sel.from, sel.to) && !(sel.from === c.from && sel.to === c.to),
  );
}

/** Esc in a chip's text leaves editing: the chip becomes selected. */
function leaveEditing(opts: ChipObjectsOptions) {
  return (view: EditorView): boolean => {
    if (opts.blocked?.() || view.composing || opts.composing()) return false;
    const sel = view.state.selection.main;
    const { chips } = chipsOf(view);
    const chip = chips.find(
      (c) => inChipText(c, sel.from, sel.to) && !(sel.from === c.from && sel.to === c.to),
    );
    if (!chip) return false;
    selectChip(view, chip);
    return true;
  };
}

export function chipObjects(opts: ChipObjectsOptions): Extension {
  const { openLink } = opts;
  return [
    openLink
      ? linkOpenButton({
          open: openLink,
          label: opts.openLabel ?? (() => "Open"),
          composing: opts.composing,
        })
      : [],
    ViewPlugin.define((view) => new ChipObjects(view, opts), {
      eventHandlers: {
        mousedown(this: ChipObjects, e: MouseEvent) {
          return this.down(e);
        },
      },
    }),
    Prec.high(
      keymap.of([
        { key: "Escape", run: leaveEditing(opts) },
        { key: "Alt-Shift-ArrowLeft", run: moveByWord(opts, "left") },
        { key: "Alt-Shift-ArrowRight", run: moveByWord(opts, "right") },
      ]),
    ),
  ];
}
