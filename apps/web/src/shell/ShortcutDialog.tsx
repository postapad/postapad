import { Fragment } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { t } from "../i18n";
import { formatShortcut } from "../commands/keymap";
import { isMac, useCommandState } from "../commands/platform";
import { listMenus, menuEntries, shortcutSpecs } from "../commands/registry";
import "./dialogs-cubical.css";
import { setShortcutsOpen, useShortcutsOpen } from "../commands/ui";

/** Keys inside a table cell of the WYSIWYG view (handled by the table, not commands: table-widget.ts). */
const tableKeys = (): [string, string[]][] => [
  [t("dialog.shortcuts.table.next", "Next cell (adds a row after the last cell)"), ["Tab"]],
  [t("dialog.shortcuts.table.previous", "Previous cell"), ["Shift+Tab"]],
  [t("dialog.shortcuts.table.down", "Cell below"), ["Enter", "ArrowDown"]],
  [t("dialog.shortcuts.table.up", "Cell above"), ["Shift+Enter", "ArrowUp"]],
  [t("dialog.shortcuts.table.leave", "Leave the table"), ["Escape"]],
  [t("dialog.shortcuts.table.addRow", "Add a row below"), ["Alt+Shift+ArrowDown"]],
  [t("dialog.shortcuts.table.removeRow", "Delete the row"), ["Alt+Shift+ArrowUp"]],
  [t("dialog.shortcuts.table.addColumn", "Add a column to the right"), ["Alt+Shift+ArrowRight"]],
  [t("dialog.shortcuts.table.removeColumn", "Delete the column"), ["Alt+Shift+ArrowLeft"]],
];

/** Native modal <dialog>: focus trap, Esc and inert background come from the browser. */
export function ShortcutDialog() {
  useCommandState();
  const open = useShortcutsOpen();
  const ref = useRef<HTMLDialogElement>(null);
  const mac = isMac();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
      el.scrollTop = 0;
    }
    if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      class="dialog dialog-long"
      data-testid="shortcuts-dialog"
      aria-labelledby="shortcuts-title"
      onClose={() => setShortcutsOpen(false)}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="shortcuts-title" tabIndex={-1} autofocus>
            {t("dialog.shortcuts.title", "Keyboard shortcuts")}
          </h2>
          <div class="dialog-scroll">
            {listMenus().map((m) => {
              const rows = menuEntries(m.id).filter(
                (e) => e.command && shortcutSpecs(e.command).length,
              );
              if (!rows.length) return null;
              return (
                <section key={m.id}>
                  <h3>{m.title()}</h3>
                  <dl class="shortcut-list">
                    {rows.map(({ command: c }) => (
                      <div class="shortcut-row" key={c!.id}>
                        <dt>{c!.title()}</dt>
                        <dd>
                          {shortcutSpecs(c!).map((s, i) => (
                            <Fragment key={s}>
                              {i > 0 && " / "}
                              <kbd>{formatShortcut(s, mac)}</kbd>
                            </Fragment>
                          ))}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              );
            })}
            <section>
              <h3>{t("dialog.shortcuts.tables", "Tables (Rich text view)")}</h3>
              <dl class="shortcut-list" data-testid="shortcuts-tables">
                {tableKeys().map(([label, specs]) => (
                  <div class="shortcut-row" key={label}>
                    <dt>{label}</dt>
                    <dd>
                      {specs.map((s, i) => (
                        <Fragment key={s}>
                          {i > 0 && " / "}
                          <kbd>{formatShortcut(s, mac)}</kbd>
                        </Fragment>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
            <p class="dialog-note">
              {t(
                "dialog.shortcuts.note",
                "Shortcuts are paused while you are composing text with an input method.",
              )}
            </p>
          </div>
          <div class="dialog-actions">
            <button type="button" onClick={() => setShortcutsOpen(false)}>
              {t("dialog.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
