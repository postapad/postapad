// A GFM table in full mode, drawn as an HTML table. DOM APIs only (createElement / text nodes, never innerHTML).
//
// Each cell is a small plain-text editable region. While it has focus it shows its raw inline Markdown and every
// edit is written to the cell's own source range as one minimal change (table.ts) right away, so nothing typed is
// lost when the tab closes. During an IME composition nothing is written: the text reaches the document on
// compositionend (a tick later, once the editor has ended its own composition state), on blur and when the page
// is hidden. Without focus the cell draws its inline Markdown (table-inline.ts).
//
// Keyboard: Tab / Shift+Tab move between cells (Tab in the last cell adds a row), Enter and the arrow keys Up / Down
// move between rows, Escape and the edges leave the table, Alt+Shift+arrows add / remove a row or column, and
// Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z and Ctrl+Y undo / redo through the note's history. The
// editor's own arrow keys enter the table (full-extension.ts). Structure edits are minimal text changes: untouched
// rows stay byte-exact, ragged rows stay ragged. Read-only editor: the cells are not editable.
import { isImeProcessKey } from "../../ime-key";
import { isolateHistory } from "@codemirror/commands";
import { undoView } from "../collab/undo";
import { WidgetType, type EditorView } from "@codemirror/view";
import { t } from "../../i18n";
import {
  cellChange,
  decodeCell,
  encodeCell,
  insertColumnChanges,
  insertRowChanges,
  removeColumnChanges,
  removeRowChanges,
  type TableModel,
  type TextChange,
} from "./table";
import { isPlainInline, parseInline, renderInline } from "./table-inline";
import { cellChips, chipsSignature, renderWithChips, type CellChipCtx } from "./table-chips";

/** The current model of the table that starts at `from`, or null. */
export type TableLookup = (view: EditorView, from: number) => TableModel | null;

/**
 * The last drawn height of a table, shared by its successive widgets. CodeMirror estimates a changed block widget
 * by `estimatedHeight` until it measures it again; one line for a tall table makes it drop the table from the
 * viewport and draw it anew, which takes the focus out of the cell being typed in.
 */
export interface TableSize {
  px: number;
}

/** Class of an editable cell; the editor's own key handling ignores keys typed inside one. */
export const TABLE_CELL_CLASS = "cm-full-cell";
/** Class of the whole table widget (table + tools). */
export const TABLE_WRAP_CLASS = "cm-full-table-wrap";

interface CellState {
  /** Raw text of the cell while it has focus; otherwise it shows the rendered inline Markdown of `drawn`. */
  raw: boolean;
  composing: boolean;
  /** The text the model had when the cell was last drawn. */
  drawn: string;
  /** No edit written since the cell got focus (the first one starts a new undo step). */
  fresh: boolean;
}

interface TableUi {
  wrap: HTMLElement;
  lookup: TableLookup;
  editable: boolean;
  shape: string;
  chips: CellChipCtx;
  chipSig: string;
  last: { r: number; c: number };
  cleanup: () => void;
}

const states = new WeakMap<HTMLElement, CellState>();
const uis = new WeakMap<HTMLElement, TableUi>();

const shapeOf = (m: TableModel, editable: boolean) =>
  `${editable ? "e" : "r"}|${m.rows.map((r) => r.length).join(",")}|${m.align.join(",")}`;

/** The text the model reads back for `value` typed into a cell (escapes, one line, trimmed). */
const stored = (value: string) => decodeCell(encodeCell(value.replace(/\r\n|\r|\n/g, " "))).trim();
function modelOf(view: EditorView, ui: TableUi): TableModel | null {
  const wrap = ui.wrap;
  if (!wrap.isConnected || !view.dom.contains(wrap)) return null;
  try {
    return ui.lookup(view, view.posAtDOM(wrap));
  } catch {
    return null;
  }
}

const boxesOf = (wrap: HTMLElement): HTMLElement[] =>
  Array.from(wrap.querySelectorAll<HTMLElement>(`.${TABLE_CELL_CLASS}`));
const rowOf = (box: HTMLElement) => Number(box.dataset.row);
const colOf = (box: HTMLElement) => Number(box.dataset.col);
const stateOf = (box: HTMLElement): CellState => {
  let s = states.get(box);
  if (!s) states.set(box, (s = { raw: false, composing: false, drawn: "", fresh: true }));
  return s;
};

function setCaret(box: HTMLElement, offset: number): void {
  const doc = box.ownerDocument;
  const sel = doc.defaultView?.getSelection();
  if (!sel) return;
  const range = doc.createRange();
  const node = box.firstChild;
  if (node) range.setStart(node, Math.min(offset, node.textContent?.length ?? 0));
  else range.setStart(box, 0);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** Caret offset in the raw text of `box`, or null when the selection is elsewhere or not collapsed. */
function caretOffset(box: HTMLElement): number | null {
  const sel = box.ownerDocument.defaultView?.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return null;
  const r = sel.getRangeAt(0);
  if (!box.contains(r.startContainer)) return null;
  const pre = box.ownerDocument.createRange();
  pre.selectNodeContents(box);
  pre.setEnd(r.startContainer, r.startOffset);
  return pre.toString().length;
}

function focusBox(box: HTMLElement): void {
  box.focus();
  setCaret(box, box.textContent.length);
}

/** Draw `text` as rendered inline Markdown (nothing hidden or styled: just the text). */
function draw(box: HTMLElement, text: string, chips: CellChipCtx): void {
  const s = stateOf(box);
  s.drawn = text;
  s.raw = false;
  box.replaceChildren();
  const found = cellChips(text, chips);
  if (found.length) {
    renderWithChips(box, text, found, drawPlain);
    return;
  }
  drawPlain(box, text, true);
}

function drawPlain(box: HTMLElement, text: string, whole = false): void {
  const nodes = parseInline(text);
  if (isPlainInline(nodes, text)) {
    if (whole) box.textContent = text;
    else box.appendChild(box.ownerDocument.createTextNode(text));
  } else renderInline(box, nodes);
}

/** Show the raw text (caret at the end when the text changed under it). */
function showRaw(box: HTMLElement, text: string): void {
  const s = stateOf(box);
  s.raw = true;
  s.drawn = text;
  if (box.textContent !== text) {
    box.replaceChildren(box.ownerDocument.createTextNode(text));
    setCaret(box, text.length);
  }
}

const cellModel = (m: TableModel | null, box: HTMLElement) =>
  m?.rows[rowOf(box)]?.[colOf(box)] ?? null;

/** Write the text of a raw cell into the document as one minimal change (nothing while composing unless forced). */
function sync(view: EditorView, ui: TableUi, box: HTMLElement, force = false): void {
  const s = stateOf(box);
  if (!ui.editable || !s.raw || view.state.readOnly) return;
  if (s.composing && !force) return;
  const cell = cellModel(modelOf(view, ui), box);
  if (!cell) return;
  const value = box.textContent.replace(/\r\n|\r|\n/g, " ").trim();
  if (stored(value) === cell.text) return;
  view.dispatch({
    changes: cellChange(cell, value),
    annotations: s.fresh ? isolateHistory.of("before") : undefined,
    // "input.type.*": the history joins consecutive keystrokes of one cell into one undo step.
    userEvent: "input.type.table",
  });
  s.fresh = false;
}

function findWrap(view: EditorView, from: number): HTMLElement | null {
  for (const w of view.dom.querySelectorAll<HTMLElement>(`.${TABLE_WRAP_CLASS}`)) {
    try {
      if (view.posAtDOM(w) === from) return w;
    } catch {
      /* not attached to a position */
    }
  }
  return null;
}

/** Put the caret into a cell of the table that starts at `from`: the first or last cell, or row r / column c. */
export function focusTableCell(
  view: EditorView,
  from: number,
  which: "first" | "last" | { r: number; c: number },
): boolean {
  const wrap = findWrap(view, from);
  if (!wrap) return false;
  const boxes = boxesOf(wrap);
  if (boxes.length === 0) return false;
  let box: HTMLElement | undefined;
  if (which === "first") box = boxes[0];
  else if (which === "last") box = boxes[boxes.length - 1];
  else {
    const inRow = boxes.filter((b) => rowOf(b) === which.r);
    box =
      inRow.find((b) => colOf(b) === which.c) ?? inRow[inRow.length - 1] ?? boxes[boxes.length - 1];
  }
  if (!box || box.contentEditable === "false") return false;
  focusBox(box);
  return true;
}

/**
 * Leave the table: before it, the end of the line above; after it, the line below. Text typed on the line right
 * under a table continues the table (GFM), so when that line is blank and another follows, the caret goes past the
 * blank line, where typing starts new text.
 */
function exitTable(view: EditorView, ui: TableUi, where: "before" | "after"): void {
  const m = modelOf(view, ui);
  if (!m) return;
  const doc = view.state.doc;
  let pos = m.from > 0 ? m.from - 1 : m.from;
  if (where === "after") {
    pos = m.to;
    if (m.to < doc.length) {
      const below = doc.lineAt(m.to + 1);
      pos =
        below.text.trim() === "" && below.number < doc.lines
          ? doc.line(below.number + 1).from
          : below.from;
    }
  }
  view.focus();
  view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
}

/** Apply a structure edit computed from the current model, then put the caret back in the table. */
function restructure(
  view: EditorView,
  ui: TableUi,
  make: (m: TableModel) => TextChange[],
  focus: (m: TableModel) => { r: number; c: number },
): void {
  const active = ui.wrap.ownerDocument.activeElement;
  const inCell = active instanceof HTMLElement && ui.wrap.contains(active);
  // The IME owns a composing cell: the tools wait until it has committed (nothing is redrawn under it).
  if (inCell && stateOf(active).composing) return;
  if (inCell) sync(view, ui, active, true);
  const m = modelOf(view, ui);
  if (!m || view.state.readOnly) return;
  const changes = make(m);
  if (changes.length === 0) return;
  const to = focus(m);
  view.dispatch({ changes, annotations: isolateHistory.of("full"), userEvent: "input.table" });
  focusTableCell(view, m.from, to);
}

const addRow = (view: EditorView, ui: TableUi, r: number, c: number) =>
  restructure(
    view,
    ui,
    (m) => insertRowChanges(m, r),
    () => ({ r: r + 1, c }),
  );
const addColumn = (view: EditorView, ui: TableUi, r: number, c: number) =>
  restructure(
    view,
    ui,
    (m) => insertColumnChanges(m, c),
    () => ({ r, c: c + 1 }),
  );
const removeRow = (view: EditorView, ui: TableUi, r: number, c: number) =>
  restructure(
    view,
    ui,
    (m) => removeRowChanges(m, r),
    (m) => ({ r: Math.min(r, m.rows.length - 2), c }),
  );
const removeColumn = (view: EditorView, ui: TableUi, r: number, c: number) =>
  restructure(
    view,
    ui,
    (m) => removeColumnChanges(m, c),
    (m) => ({ r, c: Math.min(c, m.delim.length - 2) }),
  );

const plain = (e: KeyboardEvent) => !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;

/** The Latin letter of a key (event.key, or the physical key when a non-Latin layout or IME gives another). */
const letterOf = (e: KeyboardEvent) =>
  /^[a-z]$/i.test(e.key)
    ? e.key.toLowerCase()
    : /^Key[A-Z]$/.test(e.code)
      ? e.code.slice(3).toLowerCase()
      : "";

/**
 * Undo / redo typed in a cell use the editor's history (the browser's own undo of the cell knows nothing of the
 * note). The cell's pending text is written first; the cell then shows the restored text.
 */
function undoInCell(view: EditorView, ui: TableUi, box: HTMLElement, isRedo: boolean): void {
  sync(view, ui, box, true);
  let from = -1;
  try {
    from = view.posAtDOM(ui.wrap);
  } catch {
    /* not attached */
  }
  undoView(view, isRedo); // a live session's own undo while one is bound
  stateOf(box).fresh = true;
  // The editor may have moved the selection into its own text, or a row / column change redrew the table.
  if (box.isConnected) focusBox(box);
  else if (from < 0 || !focusTableCell(view, from, { r: rowOf(box), c: colOf(box) })) view.focus();
}

function onKey(view: EditorView, ui: TableUi, box: HTMLElement, e: KeyboardEvent): void {
  if (e.isComposing || isImeProcessKey(e)) return; // the IME owns these keys while composing
  const boxes = boxesOf(ui.wrap);
  const at = boxes.indexOf(box);
  const r = rowOf(box);
  const c = colOf(box);
  const go = (target: HTMLElement | undefined, out: "before" | "after") => {
    e.preventDefault();
    if (target) focusBox(target);
    else exitTable(view, ui, out);
  };
  const vertical = (dr: number) => {
    const row = boxes.filter((b) => rowOf(b) === r + dr);
    return row.find((b) => colOf(b) === c) ?? row[row.length - 1];
  };
  const letter = letterOf(e);
  if (
    (e.ctrlKey || e.metaKey) &&
    !e.altKey &&
    (letter === "z" || (letter === "y" && !e.shiftKey))
  ) {
    e.preventDefault();
    undoInCell(view, ui, box, letter === "y" || e.shiftKey);
  } else if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    if (e.shiftKey) go(boxes[at - 1], "before");
    else if (boxes[at + 1]) focusBox(boxes[at + 1]!);
    else addRow(view, ui, r, 0);
  } else if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    go(e.shiftKey ? vertical(-1) : vertical(1), e.shiftKey ? "before" : "after");
  } else if (e.key === "Escape" && plain(e)) {
    go(undefined, "after");
  } else if (e.key === "ArrowDown" && plain(e)) {
    go(vertical(1), "after");
  } else if (e.key === "ArrowUp" && plain(e)) {
    go(vertical(-1), "before");
  } else if (e.key === "ArrowLeft" && plain(e) && at === 0 && caretOffset(box) === 0) {
    go(undefined, "before");
  } else if (
    e.key === "ArrowRight" &&
    plain(e) &&
    at === boxes.length - 1 &&
    caretOffset(box) === box.textContent.length
  ) {
    go(undefined, "after");
  } else if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey) {
    const op =
      e.key === "ArrowDown"
        ? addRow
        : e.key === "ArrowRight"
          ? addColumn
          : e.key === "ArrowUp"
            ? removeRow
            : e.key === "ArrowLeft"
              ? removeColumn
              : null;
    if (op) {
      e.preventDefault();
      op(view, ui, r, c);
    }
  }
}

function cellBox(view: EditorView, ui: TableUi, text: string, r: number, c: number): HTMLElement {
  const box = document.createElement("span");
  box.className = TABLE_CELL_CLASS;
  box.contentEditable = ui.editable ? "plaintext-only" : "false";
  box.dataset.row = String(r);
  box.dataset.col = String(c);
  draw(box, text, ui.chips);
  if (!ui.editable) return box;
  const s = stateOf(box);
  box.addEventListener("focus", () => {
    ui.last = { r, c };
    s.fresh = true;
    const cell = cellModel(modelOf(view, ui), box);
    showRaw(box, cell?.text ?? s.drawn);
  });
  box.addEventListener("blur", () => {
    // A table removed from the editor (document switch) writes nothing: its document is gone.
    if (!ui.wrap.isConnected || !view.dom.contains(ui.wrap)) return;
    sync(view, ui, box, true);
    s.composing = false;
    draw(box, cellModel(modelOf(view, ui), box)?.text ?? s.drawn, ui.chips);
  });
  box.addEventListener("input", () => {
    if (!s.composing) sync(view, ui, box);
  });
  box.addEventListener("compositionstart", () => {
    s.composing = true;
  });
  box.addEventListener("compositionend", () => {
    s.composing = false;
    // After the editor has ended its own composition state (its listener runs after this one, on the way up), so
    // the decorations are rebuilt around this change and the next lookup sees the new positions.
    setTimeout(() => sync(view, ui, box), 0);
  });
  box.addEventListener("keydown", (e) => onKey(view, ui, box, e));
  return box;
}

function toolButton(label: string, run: () => void, disabled?: () => boolean): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "cm-full-table-tool";
  b.textContent = label;
  b.title = label;
  // Keep the focus (and the caret) in the cell.
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", () => {
    if (!disabled?.()) run();
  });
  return b;
}

export class TableWidget extends WidgetType {
  constructor(
    readonly model: TableModel,
    readonly cellsEditable: boolean,
    private readonly lookup: TableLookup,
    private readonly size: TableSize = { px: -1 },
    private readonly chips: CellChipCtx = { labels: [], resolve: undefined },
  ) {
    super();
    this.chipSig = chipsSignature(
      model.rows.flatMap((r) => r.map((c) => c.text)),
      chips,
    );
  }

  private readonly chipSig: string;

  override get estimatedHeight(): number {
    return this.size.px;
  }

  /** Remember the drawn height (read in the editor's measure phase, no extra layout). */
  private measure(view: EditorView, dom: HTMLElement): void {
    const size = this.size;
    view.requestMeasure({
      key: size,
      read: () => (dom.isConnected ? dom.getBoundingClientRect().height / (view.scaleY || 1) : -1),
      write: (px) => {
        if (px > 0) size.px = px;
      },
    });
  }

  override eq(other: TableWidget): boolean {
    return (
      other.cellsEditable === this.cellsEditable &&
      other.chipSig === this.chipSig &&
      JSON.stringify(other.model.rows) === JSON.stringify(this.model.rows) &&
      JSON.stringify(other.model.align) === JSON.stringify(this.model.align)
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = TABLE_WRAP_CLASS;
    wrap.contentEditable = "false";
    const ui: TableUi = {
      wrap,
      lookup: this.lookup,
      editable: this.cellsEditable,
      shape: shapeOf(this.model, this.cellsEditable),
      chips: this.chips,
      chipSig: this.chipSig,
      last: { r: 0, c: 0 },
      cleanup: () => undefined,
    };
    uis.set(wrap, ui);
    const table = document.createElement("table");
    table.className = "cm-full-table";
    const width = Math.max(...this.model.rows.map((r) => r.length), 1);
    this.model.rows.forEach((row, r) => {
      const tr = document.createElement("tr");
      for (let c = 0; c < width; c++) {
        const cell = row[c];
        const td = document.createElement(r === 0 ? "th" : "td");
        const align = this.model.align[c];
        if (align) td.dataset.align = align;
        if (cell) td.appendChild(cellBox(view, ui, cell.text, r, c));
        tr.appendChild(td);
      }
      table.appendChild(tr);
    });
    wrap.appendChild(table);
    if (this.cellsEditable) {
      const tools = document.createElement("div");
      tools.className = "cm-full-table-tools";
      const at = () => ui.last;
      tools.append(
        toolButton(t("editor.table.addRow", "Add row"), () => addRow(view, ui, at().r, at().c)),
        toolButton(t("editor.table.addColumn", "Add column"), () =>
          addColumn(view, ui, at().r, at().c),
        ),
        toolButton(t("editor.table.removeRow", "Delete row"), () =>
          removeRow(view, ui, at().r, at().c),
        ),
        toolButton(t("editor.table.removeColumn", "Delete column"), () =>
          removeColumn(view, ui, at().r, at().c),
        ),
      );
      wrap.appendChild(tools);
      // Before the page goes away (or is hidden) a cell in the middle of a composition writes what it shows now.
      // Capture phase: this runs before the note binding's own flush on the same event.
      const flush = () => {
        if (!wrap.isConnected) return;
        for (const box of boxesOf(wrap)) sync(view, ui, box, true);
      };
      const onVisibility = () => {
        if (wrap.ownerDocument.visibilityState === "hidden") flush();
      };
      window.addEventListener("pagehide", flush, true);
      window.addEventListener("visibilitychange", onVisibility, true);
      ui.cleanup = () => {
        window.removeEventListener("pagehide", flush, true);
        window.removeEventListener("visibilitychange", onVisibility, true);
      };
    }
    this.measure(view, wrap);
    return wrap;
  }

  /** Keep the DOM (and the focus and caret in it) when only cell texts changed; a new shape is redrawn. */
  override updateDOM(dom: HTMLElement, view: EditorView): boolean {
    const ui = uis.get(dom);
    if (ui?.shape !== shapeOf(this.model, this.cellsEditable)) return false;
    ui.lookup = this.lookup;
    ui.chips = this.chips;
    const resig = ui.chipSig !== this.chipSig;
    ui.chipSig = this.chipSig;
    this.measure(view, dom);
    const doc = dom.ownerDocument;
    for (const box of boxesOf(dom)) {
      const cell = this.model.rows[rowOf(box)]?.[colOf(box)];
      if (!cell) return false;
      const s = stateOf(box);
      if (s.composing) continue; // never touch a cell in the middle of a composition
      if (s.raw && doc.activeElement === box) {
        // Its own edit coming back: leave the text and the caret alone. Anything else (undo, another window).
        if (stored(box.textContent.replace(/\r\n|\r|\n/g, " ")) !== cell.text)
          showRaw(box, cell.text);
        s.drawn = cell.text;
      } else if (s.drawn !== cell.text || resig) draw(box, cell.text, ui.chips);
    }
    return true;
  }

  override destroy(dom: HTMLElement): void {
    uis.get(dom)?.cleanup();
    uis.delete(dom);
  }

  override ignoreEvent(): boolean {
    return true;
  }
}
