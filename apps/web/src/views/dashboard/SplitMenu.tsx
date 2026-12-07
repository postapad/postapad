// A split dropdown button ("Sort by | Last changed") that opens a menu of choices; checkmarks for the chosen ones.
import { isComposingKey } from "../../ime-key";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../../icons/Icon";

export interface MenuChoice {
  id: string;
  label: string;
  checked?: boolean;
  disabled?: boolean;
  title?: string;
  /** Indent level for tree menus. */
  depth?: number;
}

export function SplitMenu(p: {
  label: string;
  value: string;
  items: readonly MenuChoice[];
  onSelect: (id: string) => void;
  /** Keep the menu open after a choice (multi-select). */
  stay?: boolean;
  testid: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  // Keep the popup inside the window in every engine: where the toolbar sits low, shrink it (it scrolls) instead of
  // letting its bottom edge leave the screen.
  useLayoutEffect(() => {
    const el = pop.current;
    if (!open || !el) return;
    const fit = () => {
      el.style.maxHeight = "";
      const room = window.innerHeight - el.getBoundingClientRect().top - 8;
      if (el.offsetHeight > room) el.style.maxHeight = `${Math.max(room, 96)}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open, p.items.length]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [open]);
  useEffect(() => {
    if (open)
      root.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([disabled])')?.focus();
  }, [open]);
  const onKey = (e: KeyboardEvent) => {
    if (isComposingKey(e)) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [
      ...(root.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])') ?? []),
    ];
    if (items.length === 0) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "ArrowDown" ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
    items[next]!.focus();
  };
  return (
    <div class="dash-split" ref={root} onKeyDown={onKey}>
      <button
        type="button"
        class="btn btn--sm dash-split-btn"
        ref={button}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={p.testid}
        onClick={() => setOpen(!open)}
      >
        <span class="dash-split-label">{p.label}</span>
        <span class="dash-split-value">{p.value}</span>
        <Icon name="chevron" size="sm" class="dash-split-chev" />
      </button>
      {open && (
        <div
          ref={pop}
          class="dash-menu menu-pop"
          role="menu"
          aria-label={p.label}
          data-testid={`${p.testid}-menu`}
        >
          {p.items.map((it) => (
            <button
              key={it.id}
              type="button"
              role="menuitemcheckbox"
              aria-checked={it.checked === true}
              class="dash-menu-item"
              disabled={it.disabled}
              title={it.title}
              data-testid={`${p.testid}-item`}
              data-id={it.id}
              style={
                it.depth ? { paddingInlineStart: `calc(10px + ${it.depth} * 14px)` } : undefined
              }
              onClick={() => {
                p.onSelect(it.id);
                if (!p.stay) {
                  setOpen(false);
                  button.current?.focus();
                }
              }}
            >
              <span class="dash-menu-check" aria-hidden="true">
                {it.checked ? "✓" : ""}
              </span>
              <span class="dash-menu-text">{it.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
