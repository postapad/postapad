// The print dialog (File > Print…, Ctrl/Cmd+P): what to do with the notes a note links to, and a few page options.
// A native modal <dialog>: focus trap, Esc and the inert background come from the browser; a click outside closes it.
import { useEffect, useRef } from "preact/hooks";
import { t, useLang } from "../i18n";
import { selectedId } from "../notes";
import type { LinkedMode } from "./plan";
import { printNote } from "./run";
import { setPrintOpen, setPrintOptions, usePrintState } from "./state";

const modes = (): { id: LinkedMode; label: string; hint: string }[] => [
  {
    id: "inline",
    label: t("print.linked.inline", "As one document"),
    hint: t("print.linked.inlineHint", "Embedded notes are written out in place."),
  },
  {
    id: "after",
    label: t("print.linked.after", "Linked notes after this note"),
    hint: t(
      "print.linked.afterHint",
      "Notes it links to or embeds follow it, each with its title.",
    ),
  },
  {
    id: "none",
    label: t("print.linked.none", "This note only"),
    hint: t("print.linked.noneHint", "Embedded notes stay as links."),
  },
];

export function PrintDialog() {
  useLang();
  const { open, options } = usePrintState();
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  const run = (): void => {
    const id = selectedId();
    setPrintOpen(false);
    if (id !== null) void printNote(id, options);
  };

  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="print-dialog"
      aria-labelledby="print-title"
      onClose={() => setPrintOpen(false)}
    >
      {open && (
        <form
          class="dialog-body print-form"
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <h2 id="print-title">{t("print.title", "Print")}</h2>
          <fieldset class="print-group">
            <legend>{t("print.linked.legend", "Linked notes")}</legend>
            {modes().map((m) => (
              <label class="print-option" key={m.id}>
                <input
                  type="radio"
                  name="print-linked"
                  value={m.id}
                  checked={options.linked === m.id}
                  data-testid={`print-linked-${m.id}`}
                  onChange={() => setPrintOptions({ ...options, linked: m.id })}
                />
                <span>
                  {m.label}
                  <small class="print-hint">{m.hint}</small>
                </span>
              </label>
            ))}
          </fieldset>
          <label class="print-option">
            <input
              type="checkbox"
              checked={options.title}
              data-testid="print-title-option"
              onChange={(e) => setPrintOptions({ ...options, title: e.currentTarget.checked })}
            />
            <span>{t("print.option.title", "Print the note title as a heading")}</span>
          </label>
          <label class="print-option">
            <input
              type="checkbox"
              checked={options.date}
              data-testid="print-date-option"
              onChange={(e) => setPrintOptions({ ...options, date: e.currentTarget.checked })}
            />
            <span>{t("print.option.date", "Print the date")}</span>
          </label>
          <label class="print-option">
            <input
              type="checkbox"
              checked={options.pageBreaks}
              disabled={options.linked !== "after"}
              data-testid="print-pagebreak-option"
              onChange={(e) => setPrintOptions({ ...options, pageBreaks: e.currentTarget.checked })}
            />
            <span>{t("print.option.pageBreaks", "Start each linked note on a new page")}</span>
          </label>
          <div class="dialog-actions">
            <button type="button" data-testid="print-cancel" onClick={() => setPrintOpen(false)}>
              {t("dialog.cancel", "Cancel")}
            </button>
            <button type="submit" data-testid="print-run">
              {t("print.run", "Print")}
            </button>
          </div>
        </form>
      )}
    </dialog>
  );
}
