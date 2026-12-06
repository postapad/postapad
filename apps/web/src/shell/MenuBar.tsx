import { useEffect, useRef, useState } from "preact/hooks";
import { LogoMark } from "../brand/LogoMark";
import { t } from "../i18n";
import {
  isEnabled,
  listMenus,
  menuEntries,
  runCommand,
  shortcutSpecs,
  type Command,
} from "../commands/registry";
import { formatShortcut } from "../commands/keymap";
import { isMac, useCommandState } from "../commands/platform";
import { UpdateBadge } from "../update";
import { BoardButton } from "../board";
import { CalendarButton } from "../views/calendar/CalendarButton";
import { ProfileChip } from "../profiles/ProfileChip";
import { getPlatform } from "../platform";
import { getSettings } from "../settings";

/** WAI-ARIA menubar over the command registry. Click or Enter/Down opens, Left/Right switch, Esc closes. */
export function MenuBar() {
  useCommandState();
  const [open, setOpen] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const mac = isMac();
  const menus = listMenus();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(null);
    };
    const onBlur = () => setOpen(null);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  // F10 focuses the menu bar (not on Mac, never while composing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F10" && !e.isComposing && !mac && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        rootRef.current?.querySelector<HTMLElement>('[role="menuitem"][data-top]')?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mac]);

  const focusItem = (menuId: string, which: "first" | "last" | number) => {
    queueMicrotask(() => {
      const items = [
        ...(rootRef.current?.querySelectorAll<HTMLElement>(
          `[data-menu="${menuId}"] [role^="menuitem"]:not([aria-disabled="true"])`,
        ) ?? []),
      ];
      const el =
        which === "first" ? items[0] : which === "last" ? items[items.length - 1] : items[which];
      el?.focus();
    });
  };

  const topKeys = (e: KeyboardEvent, index: number, id: string) => {
    const move = (d: number) => {
      const next = menus[(index + d + menus.length) % menus.length]!;
      const wasOpen = open !== null;
      if (wasOpen) setOpen(next.id);
      rootRef.current?.querySelector<HTMLElement>(`[data-top="${next.id}"]`)?.focus();
    };
    if (e.key === "ArrowRight") move(1);
    else if (e.key === "ArrowLeft") move(-1);
    else if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      setOpen(id);
      focusItem(id, "first");
    } else if (e.key === "ArrowUp") {
      setOpen(id);
      focusItem(id, "last");
    } else if (e.key === "Escape") setOpen(null);
    else return;
    e.preventDefault();
  };

  const itemKeys = (e: KeyboardEvent, index: number, id: string) => {
    const list = e.currentTarget as HTMLElement;
    const items = [
      ...(list
        .closest("[role=menu]")
        ?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])') ?? []),
    ];
    const at = items.indexOf(list);
    const topEl = () => rootRef.current?.querySelector<HTMLElement>(`[data-top="${id}"]`);
    if (e.key === "ArrowDown") items[(at + 1) % items.length]?.focus();
    else if (e.key === "ArrowUp") items[(at - 1 + items.length) % items.length]?.focus();
    else if (e.key === "Home") items[0]?.focus();
    else if (e.key === "End") items[items.length - 1]?.focus();
    else if (e.key === "Escape") {
      setOpen(null);
      topEl()?.focus();
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      const next =
        menus[(index + (e.key === "ArrowRight" ? 1 : -1) + menus.length) % menus.length]!;
      setOpen(next.id);
      rootRef.current
        ?.querySelector<HTMLElement>(`[data-top="${next.id}"]`)
        ?.focus({ preventScroll: true });
      focusItem(next.id, "first");
    } else if (e.key === "Tab") setOpen(null);
    else return;
    e.preventDefault();
  };

  const activate = (c: Command, id: string) => {
    setOpen(null);
    rootRef.current?.querySelector<HTMLElement>(`[data-top="${id}"]`)?.focus();
    void runCommand(c.id);
  };

  return (
    <div class="menubar-wrap" ref={rootRef}>
      {/* Narrow windows show the sidebar as an overlay; this button is its visible toggle (hidden when wide). */}
      <button
        type="button"
        class="btn btn--ghost btn--icon btn--sm sidebar-toggle"
        data-testid="sidebar-toggle"
        aria-label={t("cmd.view.toggleSidebar", "Show sidebar")}
        aria-pressed={getSettings().sidebarVisible}
        onClick={() => void runCommand("view.toggleSidebar")}
      >
        <span aria-hidden="true">☰</span>
      </button>
      <LogoMark size={20} class="app-mark" />
      <span class="app-name">{t("app.name", "Postapad")}</span>
      <div role="menubar" aria-label={t("menu.label", "Menu bar")} class="menubar">
        {menus.map((m, index) => (
          <div class="menu-slot" key={m.id}>
            <button
              type="button"
              role="menuitem"
              class="menu-top"
              data-top={m.id}
              data-testid={`menu-${m.id}`}
              aria-haspopup="menu"
              aria-expanded={open === m.id}
              tabIndex={index === 0 ? 0 : -1}
              onClick={() => setOpen(open === m.id ? null : m.id)}
              onMouseEnter={() => open && setOpen(m.id)}
              onKeyDown={(e) => topKeys(e, index, m.id)}
            >
              {m.title()}
            </button>
            {open === m.id && (
              <div role="menu" class="menu-pop" data-menu={m.id} aria-label={m.title()}>
                {menuEntries(m.id).map((entry, i) => {
                  const c = entry.command;
                  if (!c) return <div role="separator" class="menu-sep" key={`s${i}`} />;
                  const enabled = isEnabled(c);
                  const specs = shortcutSpecs(c);
                  const checkable = c.checked !== undefined;
                  return (
                    <button
                      type="button"
                      key={c.id}
                      role={checkable ? "menuitemcheckbox" : "menuitem"}
                      aria-checked={checkable ? c.checked!() : undefined}
                      aria-disabled={enabled ? undefined : "true"}
                      aria-keyshortcuts={specs[0] ? formatShortcut(specs[0], mac) : undefined}
                      class="menu-item"
                      title={c.description?.()}
                      data-testid={`cmd-${c.id}`}
                      tabIndex={-1}
                      onClick={() => enabled && activate(c, m.id)}
                      onKeyDown={(e) => itemKeys(e, index, m.id)}
                    >
                      <span class="menu-check" aria-hidden="true">
                        {c.checked?.() ? "✓" : ""}
                      </span>
                      <span class="menu-label">
                        {c.title()}
                        {c.description && <span class="menu-desc">{c.description()}</span>}
                      </span>
                      <span class="menu-key">{specs[0] ? formatShortcut(specs[0], mac) : ""}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ))}
      </div>
      <UpdateBadge />
      <CalendarButton />
      <BoardButton />
      {!getPlatform().desktop && <ProfileChip />}
    </div>
  );
}
