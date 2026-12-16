import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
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
import { PluginToolbarButtons } from "../plugins/ui/PluginToolbarButtons";
import { CalendarButton } from "../views/calendar/CalendarButton";
import { ProfileChip } from "../profiles/ProfileChip";
import { getPlatform } from "../platform";
import { getSettings } from "../settings";
import { attachMenuScroll } from "./menuScroll";

/** WAI-ARIA menubar over the command registry. Click or Enter/Down opens, Left/Right switch, Esc closes. */
export function MenuBar() {
  useCommandState();
  const [open, setOpen] = useState<string | null>(null);
  // The submenu (a nested list inside the open menu) that is expanded.
  const [subOpen, setSubOpen] = useState<string | null>(null);
  // Phones: the menu titles live behind one "Menu" button (CSS shows it only there).
  const [phoneOpen, setPhoneOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  // The menu a hover just switched to: the click that follows it keeps it open instead of closing it again.
  const hoverOpened = useRef<string | null>(null);
  const mac = isMac();
  const menus = listMenus();

  useEffect(() => setSubOpen(null), [open]);

  useEffect(() => {
    if (!open && !phoneOpen) return;
    const onDown = (e: Event) => {
      if (!rootRef.current?.contains(e.target as Node)) {
        setOpen(null);
        setPhoneOpen(false);
      }
    };
    const onBlur = () => setOpen(null);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open, phoneOpen]);

  // An open menu never leaves the window: shift it left when it would pass the right edge, and give it the
  // height that is left below its title (it scrolls inside). Phones show it in flow instead (see shell.css).
  useLayoutEffect(() => {
    if (!open) return;
    const pop = rootRef.current?.querySelector<HTMLElement>(`.menu-pop[data-menu="${open}"]`);
    const slot = pop?.parentElement;
    if (!pop || !slot) return;
    const place = () => {
      pop.style.left = "";
      pop.style.maxHeight = "";
      if (window.matchMedia("(max-width: 700px)").matches) return;
      const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
      const edge = 8;
      const vw = document.documentElement.clientWidth;
      const slotLeft = slot.getBoundingClientRect().left;
      const width = pop.offsetWidth * zoom;
      let shift = Math.min(0, vw - edge - (slotLeft + width));
      shift = Math.max(shift, edge - slotLeft);
      if (shift !== 0) pop.style.left = `${shift / zoom}px`;
      const room = (window.innerHeight - slot.getBoundingClientRect().bottom - edge) / zoom;
      if (room > 120) pop.style.maxHeight = `${room}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  // Scroll hints (strips with a triangle at the edges of a menu that overflows) follow the open menu.
  useEffect(() => {
    if (!open) return;
    const pop = rootRef.current?.querySelector<HTMLElement>(`.menu-pop[data-menu="${open}"]`);
    return pop ? attachMenuScroll(pop) : undefined;
  }, [open]);

  // F10 focuses the menu bar (not on Mac, never while composing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === "F10" &&
        !e.shiftKey &&
        !e.isComposing &&
        !mac &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey
      ) {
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
    } else if (e.key === "Escape") {
      // With no list open, Escape closes the phone menu sheet and returns focus to its button.
      if (open === null && phoneOpen) {
        setPhoneOpen(false);
        rootRef.current?.querySelector<HTMLElement>('[data-testid="menu-phone"]')?.focus();
      } else setOpen(null);
    } else return;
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
    setPhoneOpen(false);
    rootRef.current?.querySelector<HTMLElement>(`[data-top="${id}"]`)?.focus();
    void runCommand(c.id, "menu");
  };

  const renderItem = (c: Command, index: number, id: string, hasChecks = false) => {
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
        data-command={c.id}
        tabIndex={-1}
        onClick={() => enabled && activate(c, id)}
        onKeyDown={(e) => itemKeys(e, index, id)}
      >
        {hasChecks && (
          <span class="menu-check" aria-hidden="true">
            {c.checked?.() ? "✓" : ""}
          </span>
        )}
        <span class="menu-label">
          {c.title()}
          {c.description && <span class="menu-desc">{c.description()}</span>}
        </span>
        <span class="menu-key">{specs[0] ? formatShortcut(specs[0], mac) : ""}</span>
      </button>
    );
  };

  return (
    <div class="menubar-wrap" ref={rootRef}>
      {/* Hides and shows the sidebar (narrow windows show it as an overlay). */}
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
      <button
        type="button"
        class="btn btn--sm menu-phone-btn"
        data-testid="menu-phone"
        aria-haspopup="true"
        aria-expanded={phoneOpen}
        onClick={() => {
          setPhoneOpen(!phoneOpen);
          setOpen(null);
        }}
      >
        {t("menu.phone", "Menu")}
      </button>
      <div
        role="menubar"
        aria-label={t("menu.label", "Menu bar")}
        class="menubar"
        data-phone-open={phoneOpen ? "true" : undefined}
      >
        {menus.map((m, index) => {
          const entries = open === m.id ? menuEntries(m.id) : [];
          // Only a menu with checkable items keeps the gutter for the check mark.
          const hasChecks = entries.some((x) => x.command?.checked !== undefined);
          return (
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
                onClick={() => {
                  if (hoverOpened.current === m.id) {
                    hoverOpened.current = null;
                    return;
                  }
                  setOpen(open === m.id ? null : m.id);
                }}
                onMouseEnter={() => {
                  if (!open || open === m.id || window.matchMedia("(max-width: 700px)").matches)
                    return;
                  hoverOpened.current = m.id;
                  setOpen(m.id);
                }}
                onMouseLeave={() => {
                  hoverOpened.current = null;
                }}
                onKeyDown={(e) => topKeys(e, index, m.id)}
              >
                {m.title()}
              </button>
              {open === m.id && (
                <div role="menu" class="menu-pop" data-menu={m.id} aria-label={m.title()}>
                  <div class="menu-scroll-strip" data-scroll-strip="up" aria-hidden="true">
                    <span>▲</span>
                  </div>
                  {entries.map((entry, i) => {
                    const sub = entry.submenu;
                    if (sub) {
                      const expanded = subOpen === sub.id;
                      return (
                        <Fragment key={`sub-${sub.id}`}>
                          <button
                            type="button"
                            role="menuitem"
                            aria-haspopup="menu"
                            aria-expanded={expanded}
                            class="menu-item menu-submenu"
                            data-submenu={sub.id}
                            data-testid={`submenu-${sub.id}`}
                            tabIndex={-1}
                            onClick={() => setSubOpen(expanded ? null : sub.id)}
                            onKeyDown={(e) => itemKeys(e, index, m.id)}
                          >
                            <span class="menu-label">{sub.title()}</span>
                            <span class="menu-key" aria-hidden="true">
                              {expanded ? "▾" : "▸"}
                            </span>
                          </button>
                          {expanded && (
                            <div role="group" class="menu-subitems" data-submenu-items={sub.id}>
                              {sub.items.map((c) => renderItem(c, index, m.id))}
                            </div>
                          )}
                        </Fragment>
                      );
                    }
                    const c = entry.command;
                    if (!c) return <div role="separator" class="menu-sep" key={`s${i}`} />;
                    return renderItem(c, index, m.id, hasChecks);
                  })}
                  <div class="menu-scroll-strip" data-scroll-strip="down" aria-hidden="true">
                    <span>▼</span>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <UpdateBadge />
      <CalendarButton />
      <BoardButton />
      <PluginToolbarButtons />
      {!getPlatform().desktop && import.meta.env.VITE_DEMO !== "1" && <ProfileChip />}
    </div>
  );
}
