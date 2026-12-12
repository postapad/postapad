// Editor toolbar chip "Also open in N other windows" (option "Edit one note in several windows at once"): lists the
// other windows of this device that show the note, each with Show and Close. Hidden while the option is off or the
// note is in this window only.
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../i18n";
import {
  closeWindow,
  installLocalShare,
  isSharingOn,
  sharedWindows,
  showWindow,
  subscribeSharedWindows,
  type SharedWindow,
} from "./local-share";
import "./local-share.css";

const kindLabel = (w: SharedWindow): string =>
  w.kind === "main"
    ? t("windows.shared.kind.main", "Main window")
    : t("windows.shared.kind.note", "Note window");

export function SharedWindowsChip() {
  const [list, setList] = useState(sharedWindows);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    installLocalShare();
    return subscribeSharedWindows(() => setList(sharedWindows()));
  }, []);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  useEffect(() => {
    if (list.length === 0) setOpen(false);
  }, [list.length]);
  if (!isSharingOn() || list.length === 0) return null;
  const label =
    list.length === 1
      ? t("windows.shared.one", "Also open in 1 other window")
      : t("windows.shared.many", "Also open in {n} other windows", { n: list.length });
  return (
    <div class="shared-windows" ref={box}>
      <button
        type="button"
        class="btn btn--ghost btn--sm shared-windows-chip"
        data-testid="shared-windows-chip"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((o) => !o)}
      >
        {label}
      </button>
      {open && (
        <ul
          class="shared-windows-list"
          data-testid="shared-windows-list"
          aria-label={t("windows.shared.list", "Other windows with this note")}
        >
          {list.map((w, i) => (
            <li key={w.id} class="shared-windows-row" data-testid="shared-window">
              <span class="shared-windows-name">
                {kindLabel(w)}
                {list.length > 1 ? ` ${String(i + 1)}` : ""}
              </span>
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                data-testid="shared-window-show"
                onClick={() => showWindow(w.id)}
              >
                {t("windows.shared.show", "Show")}
              </button>
              <button
                type="button"
                class="btn btn--ghost btn--sm"
                data-testid="shared-window-close"
                title={
                  w.kind === "main"
                    ? t(
                        "windows.shared.close.main",
                        "The main window stays open and leaves this note",
                      )
                    : t("windows.shared.close.note", "Close that window (its changes are kept)")
                }
                onClick={() => closeWindow(w.id)}
              >
                {t("windows.shared.close", "Close")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
