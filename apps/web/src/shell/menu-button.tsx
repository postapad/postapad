// A button that opens a small menu next to it (fixed, so a scrolling sidebar never clips it). Used by the sort
// controls of the note lists, the "⋯" of the groups heading and the pane menus. Arrow keys, Home/End move between the
// entries, Escape closes and puts the focus back on the button, Tab closes.
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon, type IconName } from "../icons/Icon";
import { isImeProcessKey } from "../ime-key";

export interface MenuEntry {
  /** Becomes the entry's data-testid. */
  id: string;
  label: string;
  /** Runs inside the click (a window may open only from one). */
  run: () => void;
  disabled?: boolean;
  icon?: IconName;
  /** Set: the entry is a radio choice (checked or not). */
  checked?: boolean;
  /** A line above this entry. */
  sepBefore?: boolean;
}

const ITEMS = '[role="menuitem"]:not([disabled]), [role="menuitemradio"]:not([disabled])';

export function MenuButton({
  entries,
  label,
  title,
  testid,
  menuTestid,
  icon = "more",
  children,
  class: cls,
}: {
  entries: readonly MenuEntry[];
  /** Accessible name of the button and the menu. */
  label: string;
  /** Tooltip; defaults to the label. */
  title?: string;
  testid: string;
  menuTestid: string;
  /** Icon of an icon-only button (ignored when `children` is given). */
  icon?: IconName;
  /** What the button shows instead of the icon. */
  children?: ComponentChildren;
  class?: string;
}) {
  const [open, setOpen] = useState(false);
  const anyIcon = entries.some((e) => e.icon !== undefined);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // A layout effect, not useEffect: that one runs only after the next paint, so a key pressed as soon as the menu
  // shows (Escape right after the click) found no listener yet and the focus still on the button.
  useLayoutEffect(() => {
    const pop = menu.current;
    const b = btn.current;
    if (!open || !pop || !b) return;
    // Under the button, its right edge on the button's (left edge when that does not fit), inside the window.
    const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
    const r = b.getBoundingClientRect();
    const m = pop.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.right - m.width, window.innerWidth - m.width - 8));
    const below = r.bottom + 4;
    const top =
      below + m.height > window.innerHeight - 8 ? Math.max(8, r.top - 4 - m.height) : below;
    pop.style.left = `${left / zoom}px`;
    pop.style.top = `${top / zoom}px`;
    (
      pop.querySelector<HTMLElement>('[aria-checked="true"]') ??
      pop.querySelector<HTMLElement>(ITEMS)
    )?.focus();
    const away = (e: Event) => {
      const target = e.target as Node;
      if (!pop.contains(target) && !b.contains(target)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.isComposing || isImeProcessKey(e)) return;
      const items = Array.from(pop.querySelectorAll<HTMLElement>(ITEMS));
      const i = items.indexOf(document.activeElement as HTMLElement);
      if (e.key === "Escape") {
        setOpen(false);
        b.focus();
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
  return (
    <span class="menu-button-wrap">
      <button
        type="button"
        ref={btn}
        class={["btn btn--ghost btn--sm", children === undefined && "btn--icon", cls]
          .filter(Boolean)
          .join(" ")}
        aria-label={label}
        title={title ?? label}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={testid}
        onClick={() => setOpen(!open)}
        // Right-click, the Menu key and Shift+F10 on the button open its menu too (the browser sends a contextmenu event).
        onContextMenu={(e) => {
          e.preventDefault();
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.isComposing || isImeProcessKey(e)) return;
          if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {children ?? <Icon name={icon} size="sm" />}
      </button>
      {open && (
        <div
          ref={menu}
          class="menu-pop menu-button-pop"
          role="menu"
          aria-label={label}
          data-testid={menuTestid}
        >
          {entries.map((e) => [
            e.sepBefore && <div key={`${e.id}-sep`} class="menu-sep" role="separator" />,
            <button
              type="button"
              key={e.id}
              role={e.checked === undefined ? "menuitem" : "menuitemradio"}
              aria-checked={e.checked}
              class="menu-item"
              data-testid={e.id}
              disabled={e.disabled}
              onClick={() => {
                e.run(); // first, inside the click
                setOpen(false);
                // Back to the button unless the entry moved the focus somewhere else (a dialog, a window).
                if (!document.activeElement || menu.current?.contains(document.activeElement))
                  btn.current?.focus();
              }}
            >
              {e.checked !== undefined ? (
                <span class="menu-check" aria-hidden="true">
                  {e.checked ? <Icon name="check" size="sm" /> : null}
                </span>
              ) : null}
              {e.icon ? (
                <Icon name={e.icon} size="sm" />
              ) : (
                anyIcon && <span class="menu-icon-space" aria-hidden="true" />
              )}
              <span class="menu-label">{e.label}</span>
            </button>,
          ])}
        </div>
      )}
    </span>
  );
}
