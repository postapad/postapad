// Context menu of a note in the sidebar: "Move to group..." and "Remove from group" (the note goes to the top
// level; nothing is deleted).
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { canWrite, moveNote } from "../notes/store";
import { requestMoveNote } from "./moveNote";
import { onNoteMenuRequest, type NoteMenuRequest } from "./noteMenuRequest";
import "./sidebar.css";

const MENU_WIDTH = 220;
const MENU_HEIGHT = 90;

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
    const away = (e: Event) => {
      if (!el.current?.contains(e.target as Node)) setReq(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [req]);

  if (!req) return null;
  const writable = canWrite() && !req.readOnly;
  const close = () => {
    setReq(null);
    req.opener?.focus();
  };
  const items: [string, string, () => void, boolean][] = [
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
    ],
    [
      "note-menu-ungroup",
      t("group.removeFromGroup", "Remove from group"),
      () => void moveNote(req.id, "").catch((err) => console.warn("note action failed", err)),
      req.group !== "",
    ],
  ];
  return (
    <div
      class="menu-pop group-menu"
      role="menu"
      data-testid="note-menu"
      ref={el}
      style={{
        left: `${Math.max(0, Math.min(req.x, window.innerWidth - MENU_WIDTH))}px`,
        top: `${req.y + MENU_HEIGHT > window.innerHeight ? Math.max(0, req.y - MENU_HEIGHT) : req.y}px`,
      }}
      onKeyDown={(e) => {
        if (e.isComposing || e.keyCode === 229) return;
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
        .map(([id, text, go]) => (
          <button
            key={id}
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid={id}
            aria-disabled={!writable}
            onClick={() => {
              setReq(null);
              if (writable) go();
            }}
          >
            <span class="menu-label">{text}</span>
          </button>
        ))}
    </div>
  );
}
