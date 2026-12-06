// Layout of the dashboard: a sidebar that docks when the container is wide enough (else a drawer behind a menu
// button), then header, tabs, toolbar and the body. Sizes come from container queries on the views container.
import { isComposingKey } from "../../ime-key";
import type { ComponentChildren } from "preact";
import { createContext } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { t } from "../../i18n";
import { Sidebar } from "./Sidebar";
import { Header } from "./Header";
import { Tabs } from "./Tabs";
import { Toolbar } from "./Toolbar";
import "./dashboard.css";
import "./dashboard-cubical.css";

export const DOCK_MIN = 672;
export const COMPACT_MAX = 448;

interface Size {
  docked: boolean;
  compact: boolean;
  drawerOpen: boolean;
  openDrawer: () => void;
  closeDrawer: () => void;
}
const SizeContext = createContext<Size>({
  docked: true,
  compact: false,
  drawerOpen: false,
  openDrawer: () => undefined,
  closeDrawer: () => undefined,
});
/** True when the dashboard container is narrower than 448 px (phone layout). */
export const useCompact = (): boolean => useContext(SizeContext).compact;
export const useDash = (): Size => useContext(SizeContext);

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Shell({ children }: { children: ComponentChildren }) {
  const root = useRef<HTMLDivElement>(null);
  const drawer = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [width, setWidth] = useState(1000);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // Set synchronously with the open/close call, so Escape never depends on render or focus timing.
  const drawerWanted = useRef(false);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const read = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth);
    };
    read();
    if (typeof ResizeObserver !== "function") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const docked = width >= DOCK_MIN;
  const open = drawerOpen && !docked;
  const dockedRef = useRef(docked);
  dockedRef.current = docked;
  const closeDrawer = () => {
    drawerWanted.current = false;
    setDrawerOpen(false);
    opener.current?.focus();
  };
  useEffect(() => {
    if (open) drawer.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  }, [open]);
  // Some browsers (WebKit) leave focus on the page body after a button click, so the key never reaches the dashboard:
  // while the drawer is open, catch Escape at the window.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingKey(e) || !drawerWanted.current || dockedRef.current)
        return;
      e.stopPropagation();
      closeDrawer();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const size: Size = {
    docked,
    compact: width < COMPACT_MAX,
    drawerOpen: open,
    openDrawer: () => {
      opener.current = document.activeElement as HTMLElement | null;
      drawerWanted.current = true;
      setDrawerOpen(true);
    },
    closeDrawer,
  };
  const onDrawerKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && !isComposingKey(e)) {
      e.stopPropagation();
      closeDrawer();
      return;
    }
    if (e.key !== "Tab") return;
    const items = [...(drawer.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  return (
    <SizeContext.Provider value={size}>
      <div
        class="dash"
        ref={root}
        data-testid="dashboard"
        data-docked={docked ? "true" : "false"}
        data-compact={size.compact ? "true" : "false"}
        onKeyDown={(e) => {
          // Escape with the drawer open closes only the drawer, wherever focus is.
          if (e.key !== "Escape" || isComposingKey(e) || !drawerWanted.current || docked) return;
          e.stopPropagation();
          closeDrawer();
        }}
      >
        {!docked && open && <div class="dash-scrim" onClick={closeDrawer} aria-hidden="true" />}
        <aside
          class="dash-sidebar"
          ref={drawer}
          data-open={open ? "true" : "false"}
          aria-label={t("dash.nav.title", "Views")}
          {...(!docked && !open ? { inert: true } : {})}
          {...(!docked && open
            ? { role: "dialog", "aria-modal": "true", onKeyDown: onDrawerKey }
            : {})}
        >
          <Sidebar />
        </aside>
        <div class="dash-main">
          <Header />
          <Tabs />
          <Toolbar />
          <div class="dash-body">{children}</div>
        </div>
      </div>
    </SizeContext.Provider>
  );
}
