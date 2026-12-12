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
import { isPicked, pickedCount, pickedIds } from "./multi-select";
import { moveMany } from "./multi-move";
import { onNoteMenuRequest, type NoteMenuRequest } from "./noteMenuRequest";
import "./sidebar.css";

const MENU_WIDTH = 220;
const MENU_HEIGHT = 270;

/**
 * The groups window's menu: it has no notes of its own, so it shows only what the main window can do for it (move,
 * remove from group, low attention), through these.
 */
export interface NoteMenuRemote {
  writable: boolean;
  low: ReadonlySet<string>;
  moveNote: (id: string, dest: string) => Promise<unknown>;
  setPrefs: (patch: { groupLowNotes: string[] }) => void;
}

/** Items that need this window's own notes, the board and the shell (not in the groups window). */
function localItems(
  req: NoteMenuRequest,
  ids: string[] | null,
  desktop: ReturnType<typeof getPlatform>["desktop"],
): [string, string, () => void, boolean, boolean][] {
  const onBoard = positionStore().has(req.id);
  return [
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
      !isSidebarWindow() && !ids, // the Share dialog is the main window's
      false,
    ],
    // The board is per device, not a change of the note: it works in a read-only window too.
    [
      "note-menu-board",
      onBoard
        ? t("cmd.note.removeFromBoard", "Remove from board")
        : t("cmd.note.addToBoard", "Add to board"),
      () => (onBoard ? removeFromBoard(req.id) : addToBoard(req.id)),
      boardAvailable() && !ids,
      false,
    ],
    // Straight from the click: the browser opens a window only inside the user's gesture.
    [
      "note-menu-window",
      t("cmd.window.openNote", "Open note in new window"),
      () => openNoteInWindow(req.id),
      windowsAvailable() && !req.readOnly && !ids,
      false,
    ],
    // Desktop only: the page sends the note id, the shell resolves the file.
    ...(desktop
      ? ([
          [
            "note-menu-reveal",
            revealTitle(desktop),
            () => void revealNote(desktop, req.id),
            !ids,
            false,
          ],
        ] as [string, string, () => void, boolean, boolean][])
      : []),
  ];
}

export function NoteMenu({ remote }: { remote?: NoteMenuRemote } = {}) {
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
  const writable = (remote ? remote.writable : canWrite()) && !req.readOnly;
  const close = () => {
    setReq(null);
    req.opener?.focus();
  };
  // [test id, label, action, shown, needs a writable note]
  const desktop = getPlatform().desktop;
  // Opens at the pointer (a key press passes the row's lower edge instead), inside the window. The menu sits in
  // the zoomed page, so the window's pixels are divided by the interface scale.
  const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
  const viewW = window.innerWidth / zoom;
  const viewH = window.innerHeight / zoom;
  const x = req.x / zoom;
  const y = req.y / zoom;
  // The picked notes when this one is among them: the menu then acts on all of them.
  const ids = isPicked(req.id) && pickedCount() > 1 ? [...pickedIds()] : null;
  const lowSet = remote ? remote.low : currentTreePrefs().low;
  const moveOne = remote ? remote.moveNote : moveNote;
  const setPrefs = remote ? remote.setPrefs : applyPrefsPatch;
  const isLow = lowSet.has(req.id.toUpperCase());
  const items: [string, string, () => void, boolean, boolean][] = [
    [
      "note-menu-move",
      ids
        ? t("group.moveNotes", "Move {count} notes to group…", { count: ids.length })
        : t("group.moveNote", "Move note to group…"),
      () =>
        requestMoveNote({
          id: req.id,
          group: req.group,
          ...(ids ? { ids } : {}),
          opener: req.opener,
        }),
      true,
      true,
    ],
    [
      "note-menu-ungroup",
      t("group.removeFromGroup", "Remove from group"),
      () =>
        void moveMany(ids ?? [req.id], (id) => moveOne(id, "")).catch((err: unknown) =>
          console.warn("note action failed", err),
        ),
      req.group !== "" || ids !== null,
      true,
    ],
    // A folded note stays in its group but sits behind the group's "more" row (a view setting, not a note change).
    [
      "note-menu-low",
      isLow
        ? t("group.low.off", "Show normally in the group")
        : t("group.low.on", "Low attention (fold away in the group)"),
      () => setPrefs({ groupLowNotes: withLow(lowSet, req.id, !isLow) }),
      req.group !== "" && !ids,
      false,
    ],
    ...(remote ? [] : localItems(req, ids, desktop)),
  ];
  return (
    <div
      class="menu-pop group-menu"
      role="menu"
      data-testid="note-menu"
      ref={el}
      style={{
        left: `${Math.max(0, Math.min(x, viewW - MENU_WIDTH))}px`,
        top: `${y + MENU_HEIGHT > viewH ? Math.max(0, y - MENU_HEIGHT) : y}px`,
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
