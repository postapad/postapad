// Context menu of a note in the sidebar: "Move to group..." and "Remove from group" (the note goes to the top
// level; nothing is deleted).
import { isImeProcessKey } from "../ime-key";
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { boardAvailable } from "../board/device";
import { addToBoard, positionStore, removeFromBoard } from "../board/store";
import { canWrite, getEntry, moveNote, setOverview } from "../notes/store";
import { getPlatform } from "../platform";
import { revealNote, revealTitle } from "../desktop/reveal";
import { openNoteInWindow } from "../windows/commands";
import { windowsAvailable } from "../windows/registry";
import { isSidebarWindow } from "../windows/sidebar-mode";
import { requestShare } from "../share/request";
import { applyPrefsPatch, currentTreePrefs, withLow } from "./group-prefs";
import { requestMoveNote } from "./moveNote";
import { onNoteMenuRequest, type NoteMenuRequest } from "./noteMenuRequest";
import "./sidebar.css";

const MENU_WIDTH = 220;
const MENU_HEIGHT = 270;

export function NoteMenu() {
  useLang();
  const [req, setReq] = useState<NoteMenuRequest | null>(null);
  const el = useRef<HTMLDivElement>(null);

  useEffect(() => {
    onNoteMenuRequest(setReq);
    return () => onNoteMenuRequest(null);
  }, []);
  useEffect(() => {
    if (!req) return;
    el.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    // While the menu is open the row's quick actions step aside (CSS), so the menu never covers them.
    const row = req.opener?.closest<HTMLElement>(".note-row") ?? null;
    row?.setAttribute("data-menu-open", "true");
    const away = (e: Event) => {
      if (!el.current?.contains(e.target as Node)) setReq(null);
    };
    document.addEventListener("pointerdown", away);
    return () => {
      document.removeEventListener("pointerdown", away);
      row?.removeAttribute("data-menu-open");
    };
  }, [req]);

  if (!req) return null;
  const writable = canWrite() && !req.readOnly;
  const close = () => {
    setReq(null);
    req.opener?.focus();
  };
  // [test id, label, action, shown, needs a writable note]
  const desktop = getPlatform().desktop;
  // Opens just below the row (not on the pointer), so it does not slice the row's own buttons.
  const rowBottom = req.opener?.closest<HTMLElement>(".note-row")?.getBoundingClientRect().bottom;
  const menuY = rowBottom !== undefined ? Math.max(req.y, rowBottom + 2) : req.y;
  const onBoard = positionStore().has(req.id);
  const lowSet = currentTreePrefs().low;
  const isLow = lowSet.has(req.id.toUpperCase());
  const items: [string, string, () => void, boolean, boolean][] = [
    [
      "note-menu-move",
      t("group.moveNote", "Move note to group…"),
      () =>
        requestMoveNote({
          id: req.id,
          group: req.group,
          opener: req.opener,
        }),
      true,
      true,
    ],
    [
      "note-menu-ungroup",
      t("group.removeFromGroup", "Remove from group"),
      () =>
        void moveNote(req.id, "").catch((err: unknown) => console.warn("note action failed", err)),
      req.group !== "",
      true,
    ],
    // A folded note stays in its group but sits behind the group's "more" row (a view setting, not a note change).
    [
      "note-menu-low",
      isLow
        ? t("group.low.off", "Show normally in the group")
        : t("group.low.on", "Low attention (fold away in the group)"),
      () => applyPrefsPatch({ groupLowNotes: withLow(lowSet, req.id, !isLow) }),
      req.group !== "",
      false,
    ],
    // The note becomes (or stops being) the overview page of the group it is in.
    [
      "note-menu-overview",
      getEntry(req.id)?.overview === true
        ? t("cmd.note.overviewOff", "Stop using note as group overview")
        : t("cmd.note.overviewOn", "Use note as group overview"),
      () =>
        void setOverview(req.id, getEntry(req.id)?.overview !== true).catch((err: unknown) =>
          console.warn("note action failed", err),
        ),
      req.group !== "",
      true,
    ],
    // Sharing only reads the note, so it works in a read-only window too.
    [
      "note-menu-share",
      t("cmd.share.note", "Share…"),
      () => requestShare({ noteId: req.id, opener: req.opener }),
      !isSidebarWindow(), // the Share dialog is the main window's
      false,
    ],
    // The board is per device, not a change of the note: it works in a read-only window too.
    [
      "note-menu-board",
      onBoard
        ? t("cmd.note.removeFromBoard", "Remove from board")
        : t("cmd.note.addToBoard", "Add to board"),
      () => (onBoard ? removeFromBoard(req.id) : addToBoard(req.id)),
      boardAvailable(),
      false,
    ],
    // Straight from the click: the browser opens a window only inside the user's gesture.
    [
      "note-menu-window",
      t("cmd.window.openNote", "Open note in new window"),
      () => openNoteInWindow(req.id),
      windowsAvailable() && !req.readOnly,
      false,
    ],
    // Desktop only: the page sends the note id, the shell resolves the file.
    ...(desktop
      ? ([
          [
            "note-menu-reveal",
            revealTitle(desktop),
            () => void revealNote(desktop, req.id),
            true,
            false,
          ],
        ] as [string, string, () => void, boolean, boolean][])
      : []),
  ];
  return (
    <div
      class="menu-pop group-menu"
      role="menu"
      data-testid="note-menu"
      ref={el}
      style={{
        left: `${Math.max(0, Math.min(req.x, window.innerWidth - MENU_WIDTH))}px`,
        top: `${menuY + MENU_HEIGHT > window.innerHeight ? Math.max(0, req.y - MENU_HEIGHT) : menuY}px`,
      }}
      onKeyDown={(e) => {
        if (e.isComposing || isImeProcessKey(e)) return;
        const all = Array.from(
          el.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
        );
        const at = all.indexOf(document.activeElement as HTMLElement);
        if (e.key === "Escape" || e.key === "Tab") {
          e.preventDefault();
          close();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const step = e.key === "ArrowDown" ? 1 : -1;
          all[(at + step + all.length) % all.length]?.focus();
        }
      }}
    >
      {items
        .filter(([, , , shown]) => shown)
        .map(([id, text, go, , needsWrite]) => (
          <button
            key={id}
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid={id}
            aria-disabled={needsWrite && !writable}
            onClick={() => {
              setReq(null);
              if (!needsWrite || writable) go();
            }}
          >
            <span class="menu-label">{text}</span>
          </button>
        ))}
    </div>
  );
}
