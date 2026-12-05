import { Fragment } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { t } from "../i18n";
import { formatShortcut } from "../commands/keymap";
import { isMac, useCommandState } from "../commands/platform";
import { listMenus, menuEntries, shortcutSpecs } from "../commands/registry";
import { setShortcutsOpen, useShortcutsOpen } from "../commands/ui";

/** Native modal <dialog>: focus trap, Esc and inert background come from the browser. */
export function ShortcutDialog() {
  useCommandState();
  const open = useShortcutsOpen();
  const ref = useRef<HTMLDialogElement>(null);
  const mac = isMac();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="shortcuts-dialog"
      aria-labelledby="shortcuts-title"
      onClose={() => setShortcutsOpen(false)}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="shortcuts-title">{t("dialog.shortcuts.title", "Keyboard shortcuts")}</h2>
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
          <p class="dialog-note">
            {t(
              "dialog.shortcuts.note",
              "Shortcuts are paused while you are composing text with an input method.",
            )}
          </p>
          <div class="dialog-actions">
            <button type="button" autofocus onClick={() => setShortcutsOpen(false)}>
              {t("dialog.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
