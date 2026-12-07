import { maybe } from "../optional-env";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { t } from "../i18n";
import { createCompositionTracker, formatShortcut } from "../commands/keymap";
import { moveIndex, rankItems } from "../commands/palette";
import { isMac, useCommandState } from "../commands/platform";
import { isEnabled, listCommands, runCommand, shortcutSpecs } from "../commands/registry";
import { setPaletteOpen, usePaletteOpen } from "../commands/ui";
import { readUsage } from "../commands/usage";

const PALETTE_COMMAND = "view.commandPalette";

/** Command palette (Mod+Shift+P; Mod+K outside the editor): fuzzy filter over enabled commands, in a native modal <dialog>. */
export function CommandPalette() {
  const rev = useCommandState();
  const open = usePaletteOpen();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const composition = useRef(createCompositionTracker());
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const mac = isMac();

  const items = useMemo(
    () =>
      open
        ? rankItems(
            listCommands()
              .filter((c) => c.id !== PALETTE_COMMAND && isEnabled(c))
              .map((c) => ({
                id: c.id,
                title: c.title(),
                desc: c.description?.(),
                specs: shortcutSpecs(c),
              })),
            query,
            readUsage(),
          )
        : [],
    [open, query, rev],
  );

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      const a = document.activeElement;
      returnFocus.current = a instanceof HTMLElement && a !== document.body ? a : null;
      setQuery("");
      setActive(0);
      composition.current.end();
      el.showModal();
      inputRef.current?.focus();
    }
    if (!open && el.open) el.close();
  }); // every render: a close+reopen within one frame leaves `open` unchanged but the dialog closed

  // Preact binds onCompositionStart/onCompositionEnd under mixed-case event names the browser never fires, so
  // listen to the real (lower-case) events. The input exists only while the palette is open.
  useEffect(() => {
    const el = inputRef.current;
    if (!open || !el) return;
    const start = () => composition.current.start();
    const end = () => composition.current.end();
    el.addEventListener("compositionstart", start);
    el.addEventListener("compositionend", end);
    return () => {
      el.removeEventListener("compositionstart", start);
      el.removeEventListener("compositionend", end);
    };
  }, [open]);

  useEffect(() => {
    maybe(document.getElementById(`palette-opt-${active}`))?.scrollIntoView?.({ block: "nearest" });
  }, [active, items]);

  const finish = (id: string | null) => {
    setPaletteOpen(false);
    const el = dialogRef.current;
    if (el?.open) el.close();
    const back = returnFocus.current;
    returnFocus.current = null;
    if (back?.isConnected) back.focus();
    // Run after the dialog is closed so the command can open its own dialog or move focus.
    if (id) queueMicrotask(() => void runCommand(id));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // Enter/arrows that belong to an IME composition must never act (Safari: keyCode 229 after compositionend).
    if (composition.current.shouldIgnore(e)) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      setActive((i) => moveIndex(i, e.key === "ArrowDown" ? 1 : -1, items.length));
    } else if (e.key === "Home" && items.length) setActive(0);
    else if (e.key === "End" && items.length) setActive(items.length - 1);
    else if (e.key === "Enter") {
      const item = items[active];
      if (item) finish(item.id);
    } else return;
    e.preventDefault();
  };

  return (
    <dialog
      ref={dialogRef}
      class="dialog palette"
      data-testid="command-palette"
      aria-label={t("dialog.palette.title", "Command palette")}
      onCancel={(e) => {
        // Esc: close synchronously so state never lags behind the dialog (a quick Ctrl+K afterwards must reopen it).
        e.preventDefault();
        finish(null);
      }}
    >
      {open && (
        <div>
          <input
            ref={inputRef}
            class="palette-input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-activedescendant={items.length ? `palette-opt-${active}` : undefined}
            aria-autocomplete="list"
            autocomplete="off"
            spellcheck={false}
            placeholder={t("dialog.palette.placeholder", "Type a command")}
            aria-label={t("dialog.palette.placeholder", "Type a command")}
            value={query}
            onInput={(e) => {
              setQuery(e.currentTarget.value);
              setActive(0);
            }}
            onBlur={() => composition.current.end()}
            onKeyDown={onKeyDown}
          />
          {items.length ? (
            <ul class="palette-list" id="palette-list" role="listbox">
              {items.map((it, i) => (
                <li
                  key={it.id}
                  id={`palette-opt-${i}`}
                  role="option"
                  class="palette-item"
                  data-testid="palette-item"
                  data-command={it.id}
                  title={it.desc}
                  aria-selected={i === active}
                  onMouseMove={() => i !== active && setActive(i)}
                  onClick={() => finish(it.id)}
                >
                  <span>{it.title}</span>
                  {it.specs.length > 0 && (
                    <kbd class="palette-key">{formatShortcut(it.specs[0]!, mac)}</kbd>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p class="palette-empty" role="status">
              {t("dialog.palette.empty", "No matching commands")}
            </p>
          )}
        </div>
      )}
    </dialog>
  );
}
