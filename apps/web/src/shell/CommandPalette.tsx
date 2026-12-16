import { maybe } from "../optional-env";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { t } from "../i18n";
import { createCompositionTracker, formatShortcut } from "../commands/keymap";
import { moveIndex, rankItems } from "../commands/palette";
import { isMac, useCommandState } from "../commands/platform";
import { isEnabled, listCommands, runCommand, shortcutSpecs } from "../commands/registry";
import { getPaletteMode, setPaletteMounted, setPaletteOpen, usePaletteOpen } from "../commands/ui";
import { readUsage } from "../commands/usage";
import { rankCandidates } from "../editor/links/candidates";
import { allEntries } from "../notes";
import { showNoteInEditor } from "../sidebar/showNote";
import { focusWindowRow, listWindows } from "../windows/list";

const PALETTE_COMMAND = "view.commandPalette";

/** What a row does when picked. */
type RowKind = "command" | "note" | "window";
interface Row {
  id: string;
  title: string;
  desc?: string;
  specs: readonly string[];
  kind: RowKind;
}

const NOTE_LIMIT = 50;

/**
 * Quick open and command palette in one native modal <dialog>, like VS Code: Mod+Shift+F lists notes; a leading ">"
 * switches to commands (Mod+Shift+P, and Mod+K outside the editor, open it with the ">" already typed); Mod+Alt+P
 * lists the open windows of this profile. Clearing the input of the command palette (Backspace over the ">") turns
 * it into note search; text typed over a selected ">" keeps it a command search.
 */
export function CommandPalette() {
  const rev = useCommandState();
  const open = usePaletteOpen();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const composition = useRef(createCompositionTracker());
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // Opened as the command palette and the input not emptied since: commands even without the ">".
  const [commandsKept, setCommandsKept] = useState(false);
  const mac = isMac();
  useEffect(() => {
    setPaletteMounted(true);
    return () => setPaletteMounted(false);
  }, []);
  const openMode = open ? getPaletteMode() : "notes";
  const lastMode = useRef(openMode);
  const mode: "notes" | "commands" | "windows" =
    openMode === "windows"
      ? "windows"
      : query.startsWith(">") || (openMode === "commands" && commandsKept)
        ? "commands"
        : "notes";

  const items = useMemo((): Row[] => {
    if (!open) return [];
    if (mode === "windows")
      return rankItems(
        listWindows().map((w) => ({
          id: w.id,
          title: w.title,
          specs: [],
          kind: "window" as const,
        })),
        query,
        {},
      );
    if (mode === "commands")
      return rankItems(
        listCommands()
          .filter((c) => c.id !== PALETTE_COMMAND && c.keyOnly !== true && isEnabled(c))
          .map((c) => ({
            id: c.id,
            title: c.title(),
            desc: c.description?.(),
            specs: shortcutSpecs(c),
            kind: "command" as const,
          })),
        query.startsWith(">") ? query.slice(1) : query,
        readUsage(),
      );
    return rankCandidates(allEntries(), query, NOTE_LIMIT, t("sidebar.untitled", "Untitled")).map(
      (n) => ({ id: n.id, title: n.label, specs: [], kind: "note" as const }),
    );
  }, [open, query, rev, mode]);

  // A layout effect: the dialog is shown in the commit that renders its content. As a passive effect it ran after
  // paint, and under load (WebKit) the list could be on screen and queryable while the dialog was still closed and
  // the input unfocused, so an early Esc (or typing) went to the page body and the palette then opened anyway.
  useLayoutEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      const a = document.activeElement;
      returnFocus.current = a instanceof HTMLElement && a !== document.body ? a : null;
      setQuery(openMode === "commands" ? ">" : "");
      setCommandsKept(openMode === "commands");
      setActive(0);
      lastMode.current = openMode;
      composition.current.end();
      el.showModal();
      inputRef.current?.focus();
    } else if (open && openMode !== lastMode.current) {
      // Opened again in another mode while showing (Mod+Shift+F, then Mod+Shift+P): the list switches.
      lastMode.current = openMode;
      setQuery(openMode === "commands" ? ">" : "");
      setCommandsKept(openMode === "commands");
      setActive(0);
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

  const finish = (row: Row | null) => {
    setPaletteOpen(false);
    const el = dialogRef.current;
    if (el?.open) el.close();
    const back = returnFocus.current;
    returnFocus.current = null;
    if (back?.isConnected) back.focus();
    // Run after the dialog is closed so the command can open its own dialog or move focus.
    if (row?.kind === "command") queueMicrotask(() => void runCommand(row.id, "palette"));
    else if (row?.kind === "note") queueMicrotask(() => showNoteInEditor(row.id));
    else if (row?.kind === "window") queueMicrotask(() => focusWindowRow(row.id));
  };

  // Fallback: an Escape the input or dialog did not handle (focus still on the page) closes the open palette.
  const finishRef = useRef(finish);
  finishRef.current = finish;
  useEffect(() => {
    if (!open) return;
    const onWindowKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (composition.current.shouldIgnore(e)) return;
      e.preventDefault();
      finishRef.current(null);
    };
    window.addEventListener("keydown", onWindowKey); // bubble: after the dialog's own handler
    return () => window.removeEventListener("keydown", onWindowKey);
  }, [open]);

  const onKeyDown = (e: KeyboardEvent) => {
    // Enter/arrows that belong to an IME composition must never act (Safari: keyCode 229 after compositionend).
    if (composition.current.shouldIgnore(e)) return;
    if (e.key === "Escape") finish(null);
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      setActive((i) => moveIndex(i, e.key === "ArrowDown" ? 1 : -1, items.length));
    } else if (e.key === "Home" && items.length) setActive(0);
    else if (e.key === "End" && items.length) setActive(items.length - 1);
    else if (e.key === "Enter") {
      const item = items[active];
      if (item) finish(item);
    } else return;
    e.preventDefault();
  };

  const placeholder =
    mode === "windows"
      ? t("dialog.palette.windowsPlaceholder", "Find a window")
      : mode === "commands"
        ? t("dialog.palette.placeholder", "Type a command")
        : t("dialog.palette.notesPlaceholder", "Search notes by title (type > for commands)");

  return (
    <dialog
      ref={dialogRef}
      class="dialog palette"
      data-testid="command-palette"
      aria-label={
        mode === "windows"
          ? t("dialog.palette.windowsTitle", "Windows")
          : t("dialog.palette.title", "Command palette")
      }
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
            placeholder={placeholder}
            aria-label={placeholder}
            value={query}
            onInput={(e) => {
              const v = e.currentTarget.value;
              setQuery(v);
              if (v === "") setCommandsKept(false);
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
                  data-command={it.kind === "command" ? it.id : undefined}
                  data-note={it.kind === "note" ? it.id : undefined}
                  data-window={it.kind === "window" ? it.id : undefined}
                  title={it.desc}
                  aria-selected={i === active}
                  onMouseMove={() => i !== active && setActive(i)}
                  onClick={() => finish(it)}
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
              {mode === "windows"
                ? t("dialog.palette.emptyWindows", "No matching windows")
                : mode === "commands"
                  ? t("dialog.palette.empty", "No matching commands")
                  : t("dialog.palette.emptyNotes", "No matching notes")}
            </p>
          )}
        </div>
      )}
    </dialog>
  );
}
