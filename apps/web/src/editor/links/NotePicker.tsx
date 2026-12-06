// The note picker: a dialog with a search box and the notes that match, opened by "Link to note". Enter or a click
// picks, Esc cancels. Enter, the arrows and Esc that belong to an IME composition never act.
import { maybe } from "../../optional-env";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { t } from "../../i18n";
import { createCompositionTracker } from "../../commands/keymap";
import { moveIndex } from "../../commands/palette";
import { allEntries, selectedId } from "../../notes";
import { rankCandidates } from "./candidates";
import { finishPick, getPickOptions, setPickerCloser, usePickerOpen } from "./picker-ui";
import type { LinkChoice } from "./link-edit";

const LIMIT = 50;

export function NotePicker() {
  const open = usePickerOpen();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const composition = useRef(createCompositionTracker());
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [embed, setEmbed] = useState(false);
  const offerEmbed = open && getPickOptions().offerEmbed === true;
  const pick = (item: LinkChoice) => finishPick(offerEmbed ? { ...item, embed } : item);

  const items = useMemo(
    () =>
      open
        ? rankCandidates(
            allEntries(),
            query,
            LIMIT,
            t("sidebar.untitled", "Untitled"),
            selectedId(),
          )
        : [],
    [open, query],
  );

  useEffect(() => {
    setPickerCloser(() => {
      const d = dialogRef.current;
      if (d?.open) d.close();
    });
    return () => setPickerCloser(null);
  }, []);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      setQuery("");
      setActive(0);
      setEmbed(getPickOptions().embed === true);
      composition.current.end();
      el.showModal();
      inputRef.current?.focus();
    }
    if (!open && el.open) el.close();
  }); // every render: a close and reopen within one frame leaves `open` unchanged but the dialog closed

  // Preact binds composition handlers under names the browser never fires: listen to the real events.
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
    maybe(document.getElementById(`note-pick-opt-${active}`))?.scrollIntoView?.({
      block: "nearest",
    });
  }, [active, items]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (composition.current.shouldIgnore(e)) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      setActive((i) => moveIndex(i, e.key === "ArrowDown" ? 1 : -1, items.length));
    } else if (e.key === "Home" && items.length) setActive(0);
    else if (e.key === "End" && items.length) setActive(items.length - 1);
    else if (e.key === "Enter") {
      const item = items[active];
      if (item) pick(item);
    } else return;
    e.preventDefault();
  };

  const title = t("dialog.notePicker.title", "Link to note");
  return (
    <dialog
      ref={dialogRef}
      class="dialog palette"
      data-testid="note-picker"
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        finishPick(null);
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
            aria-controls="note-pick-list"
            aria-activedescendant={items.length ? `note-pick-opt-${active}` : undefined}
            aria-autocomplete="list"
            autocomplete="off"
            spellcheck={false}
            placeholder={t("dialog.notePicker.placeholder", "Type a note title")}
            aria-label={title}
            data-testid="note-picker-input"
            value={query}
            onInput={(e) => {
              setQuery(e.currentTarget.value);
              setActive(0);
            }}
            onBlur={() => composition.current.end()}
            onKeyDown={onKeyDown}
          />
          {offerEmbed && (
            <label class="note-picker-embed">
              <input
                type="checkbox"
                checked={embed}
                data-testid="note-picker-embed"
                onChange={(e) => setEmbed(e.currentTarget.checked)}
              />{" "}
              {t("dialog.notePicker.embed", "Show the note inline (embed)")}
            </label>
          )}
          {items.length ? (
            <ul class="palette-list" id="note-pick-list" role="listbox">
              {items.map((it, i) => (
                <li
                  key={it.id}
                  id={`note-pick-opt-${i}`}
                  role="option"
                  class="palette-item"
                  data-testid="note-picker-item"
                  data-note-id={it.id}
                  aria-selected={i === active}
                  onMouseMove={() => i !== active && setActive(i)}
                  onClick={() => pick(it)}
                >
                  <span>{it.label}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p class="palette-empty" role="status">
              {t("dialog.notePicker.empty", "No matching notes")}
            </p>
          )}
        </div>
      )}
    </dialog>
  );
}
