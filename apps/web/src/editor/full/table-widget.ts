// A GFM table in full mode, drawn as an HTML table. DOM APIs only (createElement/textContent, never innerHTML).
// Each cell is a small plain-text editable region; its text is written back to the cell's own source range (one
// minimal change, table.ts) when the cell loses focus or on Enter, never during an IME composition. Read-only
// editor: the cells are not editable.
import { isolateHistory } from "@codemirror/commands";
import { WidgetType, type EditorView } from "@codemirror/view";
import { cellChange, type TableModel } from "./table";

/** The current model of the table that starts at `from`, or null. */
export type TableLookup = (view: EditorView, from: number) => TableModel | null;

/** Class of an editable cell; the editor's own key handling ignores keys typed inside one. */
export const TABLE_CELL_CLASS = "cm-full-cell";

export class TableWidget extends WidgetType {
  constructor(
    readonly model: TableModel,
    readonly cellsEditable: boolean,
    private readonly lookup: TableLookup,
  ) {
    super();
  }

  override eq(other: TableWidget): boolean {
    return (
      other.cellsEditable === this.cellsEditable &&
      JSON.stringify(other.model.rows) === JSON.stringify(this.model.rows) &&
      JSON.stringify(other.model.align) === JSON.stringify(this.model.align)
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const table = document.createElement("table");
    table.className = "cm-full-table";
    table.contentEditable = "false";
    const width = Math.max(...this.model.rows.map((r) => r.length), 1);
    this.model.rows.forEach((row, r) => {
      const tr = document.createElement("tr");
      for (let c = 0; c < width; c++) {
        const cell = row[c];
        const td = document.createElement(r === 0 ? "th" : "td");
        const align = this.model.align[c];
        if (align) td.dataset.align = align;
        if (cell) td.appendChild(this.cellBox(view, table, cell.text, r, c));
        tr.appendChild(td);
      }
      table.appendChild(tr);
    });
    return table;
  }

  private cellBox(
    view: EditorView,
    table: HTMLElement,
    text: string,
    r: number,
    c: number,
  ): HTMLElement {
    const box = document.createElement("span");
    box.className = TABLE_CELL_CLASS;
    box.contentEditable = this.cellsEditable ? "plaintext-only" : "false";
    box.textContent = text;
    box.dataset.row = String(r);
    box.dataset.col = String(c);
    if (!this.cellsEditable) return box;
    const commit = () => {
      // A table removed from the editor (document switch) writes nothing: its document is gone.
      if (!table.isConnected || !view.dom.contains(table) || view.state.readOnly) return;
      const value = box.textContent ?? "";
      // Where the table is now (the text before it may have changed since it was drawn).
      const fresh = this.lookup(view, view.posAtDOM(table))?.rows[r]?.[c];
      if (!fresh || value === fresh.text) return;
      view.dispatch({
        changes: cellChange(fresh, value),
        annotations: isolateHistory.of("full"),
        userEvent: "input.table",
      });
    };
    box.addEventListener("blur", commit);
    box.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return; // the IME owns Enter while composing
      if (e.key === "Enter") {
        e.preventDefault();
        box.blur();
      }
    });
    return box;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}
