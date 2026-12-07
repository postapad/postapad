// The editor's context menu with the AI skills. It exists only while AI is available (AI stays invisible until
// configured); with AI off the browser's own menu is untouched. Shift + right click always opens the browser's menu.
import { useEffect, useRef, useState } from "preact/hooks";
import { isImeProcessKey } from "../../ime-key";
import { t, useLang } from "../../i18n";
import { getCommand, isEnabled, runCommand } from "../../commands/registry";
import { useAiAvailable } from "../gate";
import { SKILL_COMMANDS } from "./commands";

const MENU_WIDTH = 280;
const MENU_HEIGHT = 205;

export function EditorAiMenu() {
  useLang();
  const available = useAiAvailable();
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const el = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!available) {
      setAt(null);
      return;
    }
    const onCtx = (e: MouseEvent): void => {
      const inEditor = (e.target as HTMLElement | null)?.closest(".editor-host .cm-content");
      if (!inEditor || e.shiftKey) return;
      e.preventDefault();
      setAt({ x: e.clientX, y: e.clientY });
    };
    document.addEventListener("contextmenu", onCtx);
    return () => document.removeEventListener("contextmenu", onCtx);
  }, [available]);
  useEffect(() => {
    if (!at) return;
    el.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const away = (e: Event): void => {
      if (!el.current?.contains(e.target as Node)) setAt(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [at]);

  if (!at || !available) return null;
  const close = (): void => {
    setAt(null);
    document.querySelector<HTMLElement>(".editor-host .cm-content")?.focus();
  };
  const items = SKILL_COMMANDS.map((id) => getCommand(id)).filter((c) => c !== undefined);
  return (
    <div
      class="menu-pop"
      role="menu"
      data-testid="editor-ai-menu"
      aria-label={t("menu.ai", "AI")}
      ref={el}
      style={{
        position: "fixed",
        left: `${Math.max(0, Math.min(at.x, window.innerWidth - MENU_WIDTH))}px`,
        top: `${at.y + MENU_HEIGHT > window.innerHeight ? Math.max(0, at.y - MENU_HEIGHT) : at.y}px`,
      }}
      onKeyDown={(e) => {
        if (e.isComposing || isImeProcessKey(e)) return;
        const all = Array.from(
          el.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
        );
        const i = all.indexOf(document.activeElement as HTMLElement);
        if (e.key === "Escape" || e.key === "Tab") {
          e.preventDefault();
          close();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
        }
      }}
    >
      {items.map((c) => (
        <button
          key={c.id}
          type="button"
          role="menuitem"
          class="menu-item"
          data-testid={`editor-ai-${c.id}`}
          aria-disabled={!isEnabled(c)}
          onClick={() => {
            setAt(null);
            if (isEnabled(c)) void runCommand(c.id);
          }}
        >
          <span class="menu-label">{c.title()}</span>
        </button>
      ))}
    </div>
  );
}
