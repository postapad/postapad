import { useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { clampSidebarWidth, getSettings, SIDEBAR_WIDTH, setSettings } from "../settings";
import { useCommandState } from "../commands/platform";
import { getCommand, isEnabled, runCommand } from "../commands/registry";
import { IconButton } from "../icons/IconButton";
import { MenuBar } from "./MenuBar";
import { CommandPalette } from "./CommandPalette";
import { ShortcutDialog } from "./ShortcutDialog";

const STEP = 16;

export function Shell() {
  useLang();
  useCommandState(); // settings changes re-render the layout
  const s = getSettings();
  const [drag, setDrag] = useState<number | null>(null);
  const startRef = useRef<{ x: number; w: number; zoom: number } | null>(null);
  const width = drag ?? s.sidebarWidth;

  const onPointerDown = (e: PointerEvent) => {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const zoom = parseFloat(document.documentElement.style.getPropertyValue("--ui-scale")) || 1;
    startRef.current = { x: e.clientX, w: s.sidebarWidth, zoom };
    e.preventDefault();
  };
  const onPointerMove = (e: PointerEvent) => {
    const st = startRef.current;
    if (st) setDrag(clampSidebarWidth(st.w + (e.clientX - st.x) / st.zoom)); // pointer px -> layout px
  };
  const onPointerUp = () => {
    if (startRef.current && drag !== null) setSettings({ sidebarWidth: drag });
    startRef.current = null;
    setDrag(null);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const w = s.sidebarWidth;
    const next =
      e.key === "ArrowLeft"
        ? w - STEP
        : e.key === "ArrowRight"
          ? w + STEP
          : e.key === "Home"
            ? SIDEBAR_WIDTH.min
            : e.key === "End"
              ? SIDEBAR_WIDTH.max
              : null;
    if (next === null) return;
    e.preventDefault();
    setSettings({ sidebarWidth: clampSidebarWidth(next) });
  };

  return (
    <div class="shell" style={{ "--sidebar-w": `${width}px` }}>
      <header class="shell-top">
        <MenuBar />
      </header>
      <div class="shell-main">
        {s.sidebarVisible && (
          <>
            <aside
              class="sidebar"
              data-testid="sidebar"
              aria-label={t("shell.sidebar.label", "Notes")}
            >
              <div class="sidebar-head">
                <IconButton
                  icon="plus"
                  label={t("cmd.file.newNote", "New note")}
                  aria-disabled={
                    !(getCommand("file.newNote") && isEnabled(getCommand("file.newNote")!))
                  }
                  onClick={() => void runCommand("file.newNote")}
                />
              </div>
              <div class="empty-state" data-testid="sidebar-empty">
                <p class="empty-title">{t("shell.sidebar.emptyTitle", "No notes yet")}</p>
                <p class="empty-hint">
                  {t("shell.sidebar.emptyHint", "Notes you create will appear here.")}
                </p>
              </div>
            </aside>
            <div
              class="splitter"
              role="separator"
              aria-orientation="vertical"
              aria-label={t("shell.sidebar.resize", "Resize sidebar")}
              aria-valuemin={SIDEBAR_WIDTH.min}
              aria-valuemax={SIDEBAR_WIDTH.max}
              aria-valuenow={width}
              tabIndex={0}
              data-testid="splitter"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
              onKeyDown={onKeyDown}
            />
          </>
        )}
        <main class="editor-pane" data-testid="editor-pane">
          <div class="empty-state">
            <h1 class="empty-title">
              {t("app.welcome", "Welcome to {name}", { name: "Postapad" })}
            </h1>
            <p class="empty-hint">
              {t(
                "shell.editor.emptyHint",
                "Select a note to start writing. Press ? for keyboard shortcuts.",
              )}
            </p>
          </div>
        </main>
      </div>
      <ShortcutDialog />
      <CommandPalette />
    </div>
  );
}
