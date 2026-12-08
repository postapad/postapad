// The menu in a pane's header: move it up or down among the panes of its slot, to another slot, into a window of its
// own, or close it. Every entry runs a registered command (the Panes menu and the palette run the same ones). A
// narrow window ignores the placements, so it shows no menu there.
import { PANE_SLOTS, WINDOWABLE_PANES, paneSlot, type PaneId } from "@postapad/core";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { getCommand, isEnabled, runCommand } from "../commands/registry";
import { t, useLang } from "../i18n";
import { IconButton } from "../icons/IconButton";
import { isImeProcessKey } from "../ime-key";
import { getSettings } from "../settings";

/** Keep in sync with the narrow-window breakpoint in shell.css (panes.tsx has the same check). */
const narrow = (): boolean =>
  typeof window !== "undefined" && window.matchMedia("(max-width: 700px)").matches;

interface Entry {
  cmd: string;
  label: string;
}

const entries = (id: PaneId): Entry[] => {
  const here = paneSlot(getSettings().layout, id);
  const slotLabel = {
    left: t("pane.menu.left", "Move to the left side"),
    right: t("pane.menu.right", "Move to the right side"),
    bottom: t("pane.menu.bottom", "Move to the bottom"),
  };
  const out: Entry[] = [
    { cmd: `pane.${id}.up`, label: t("pane.menu.up", "Move up") },
    { cmd: `pane.${id}.down`, label: t("pane.menu.down", "Move down") },
    ...PANE_SLOTS.filter((s) => s !== here).map((s) => ({
      cmd: `pane.${id}.${s}`,
      label: slotLabel[s],
    })),
  ];
  if (WINDOWABLE_PANES.includes(id))
    out.push({ cmd: `pane.${id}.window`, label: t("pane.menu.window", "Open in its own window") });
  if (id !== "groups") out.push({ cmd: `pane.${id}.close`, label: t("pane.menu.close", "Close") });
  return out.filter((e) => getCommand(e.cmd) !== undefined);
};

export function PaneMenuButton({ pane }: { pane: PaneId }) {
  useLang();
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState({ x: 0, y: 0 });
  const wrap = useRef<HTMLSpanElement>(null);
  const button = () => wrap.current?.querySelector<HTMLElement>("button") ?? null;
  const menu = useRef<HTMLDivElement>(null);
  // A layout effect, not useEffect: that one runs only after the next paint, so a key pressed as soon as the menu
  // shows (Escape right after the click) found no listener yet and the focus still on the button.
  useLayoutEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
    const away = (e: Event) => {
      const target = e.target as Node;
      if (!menu.current?.contains(target) && !wrap.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing || isImeProcessKey(e)) return;
      const items = Array.from(
        menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])') ?? [],
      );
      const i = items.indexOf(document.activeElement as HTMLElement);
      if (e.key === "Escape") {
        setOpen(false);
        button()?.focus();
      } else if (e.key === "Tab") setOpen(false);
      else if (e.key === "ArrowDown") items[(i + 1) % items.length]?.focus();
      else if (e.key === "ArrowUp") items[(i - 1 + items.length) % items.length]?.focus();
      else if (e.key === "Home") items[0]?.focus();
      else if (e.key === "End") items[items.length - 1]?.focus();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    // On the window in the capture phase: the shortcut layer may take Escape before an element sees it.
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);
  if (narrow()) return null;
  const close = (focusButton: boolean) => {
    setOpen(false);
    if (focusButton) button()?.focus();
  };
  return (
    <span class="pane-menu-wrap" ref={wrap}>
      <IconButton
        icon="more"
        size="sm"
        label={t("pane.menu.label", "Pane menu")}
        data-testid={`pane-menu-${pane}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          const r = button()?.getBoundingClientRect();
          setAt({
            x: Math.max(0, Math.min((r?.right ?? 0) - 200, window.innerWidth - 210)),
            y: Math.min(r?.bottom ?? 0, window.innerHeight - 240),
          });
          setOpen(!open);
        }}
      />
      {open && (
        <div
          ref={menu}
          class="menu-pop pane-menu"
          role="menu"
          data-testid={`pane-menu-list-${pane}`}
          aria-label={t("pane.menu.label", "Pane menu")}
          style={{ left: `${at.x}px`, top: `${at.y}px` }}
        >
          {entries(pane).map((e) => {
            const c = getCommand(e.cmd);
            return (
              <button
                type="button"
                role="menuitem"
                key={e.cmd}
                class="menu-item pane-menu-item"
                data-testid={`pane-menu-${e.cmd}`}
                disabled={!c || !isEnabled(c)}
                onClick={() => {
                  close(false);
                  void runCommand(e.cmd); // the command starts in this click (a window may open only from one)
                }}
              >
                <span class="menu-label">{e.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </span>
  );
}
