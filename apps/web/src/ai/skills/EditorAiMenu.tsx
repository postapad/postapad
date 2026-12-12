// The editor's context menu with the AI skills. The AI part exists only while AI is available (AI stays invisible
// until configured). With AI off the browser's own menu is untouched, except on bracket text that is not a label yet:
// there the menu offers "Make label". Shift + right click always opens the browser's menu.
import { useEffect, useRef, useState } from "preact/hooks";
import { isImeProcessKey } from "../../ime-key";
import { t, useLang } from "../../i18n";
import { getCommand, isEnabled, runCommand } from "../../commands/registry";
import type { Selection } from "../../editor/adapter";
import { getActiveEditor } from "../../editor/commands";
import { getSettings } from "../../settings/store";
import { showToast } from "../../shell/toast";
import { useAiAvailable } from "../gate";
import { SKILL_COMMANDS } from "./commands";
import { bracketAtCaret } from "../../labels/promote";
import { editorLabelNames, runMakeLabel } from "../../labels/run";
import type { LinkHit } from "../../editor/full/full-links";
import { openLink, openLinkInWindow } from "../../editor/open-link";
import { windowsAvailable } from "../../windows/registry";

const MENU_WIDTH = 280;

/** Whether the line of `view` that holds offset `pos` is an ATX heading line. */
function isHeadingLine(view: string, pos: number): boolean {
  const start = view.lastIndexOf("\n", pos - 1) + 1;
  const end = view.indexOf("\n", pos);
  return /^ {0,3}#{1,6}(?:[ \t]|$)/.test(view.slice(start, end < 0 ? view.length : end));
}
const MENU_HEIGHT = 330;

type EditAction = "cut" | "copy" | "paste" | "selectAll";
const EDIT_ACTIONS: readonly { id: EditAction; label: () => string }[] = [
  { id: "cut", label: () => t("ai.menu.cut", "Cut") },
  { id: "copy", label: () => t("ai.menu.copy", "Copy") },
  { id: "paste", label: () => t("ai.menu.paste", "Paste") },
  { id: "selectAll", label: () => t("ai.menu.selectAll", "Select all") },
];

/** Cut / Copy / Paste / Select all on the active editor. Each edit is one undo step (applyEdit). */
async function runEditAction(action: EditAction, saved: Selection | null): Promise<void> {
  const ed = getActiveEditor();
  if (!ed) return;
  const view = ed.getLineView();
  // The selection from when the menu opened: moving focus to the menu must not change what Cut and Copy act on.
  const clamp = (n: number) => Math.max(0, Math.min(n, view.length));
  const { from, to } = saved ? { from: clamp(saved.from), to: clamp(saved.to) } : ed.getSelection();
  if (action === "selectAll") {
    ed.setSelection(0, view.length);
    return;
  }
  if (action === "copy" || action === "cut") {
    if (from === to) return;
    if (action === "cut" && ed.isReadOnly()) return;
    try {
      await navigator.clipboard.writeText(view.slice(from, to));
    } catch {
      showToast(
        t("ai.menu.copyBlocked", "The browser did not allow copying. Press Ctrl+C instead."),
      );
      return;
    }
    if (action === "cut") ed.applyEdit({ from, to, insert: "", selFrom: from, selTo: from });
    return;
  }
  if (ed.isReadOnly()) return;
  let text: string;
  try {
    text = (await navigator.clipboard.readText()).replace(/\r\n?/g, "\n");
  } catch {
    showToast(
      t("ai.menu.pasteBlocked", "The browser did not allow pasting. Press Ctrl+V instead."),
    );
    return;
  }
  if (!text || ed.isComposing()) return;
  const at = from + text.length;
  ed.applyEdit({ from, to, insert: text, selFrom: at, selTo: at });
}

export function EditorAiMenu() {
  useLang();
  const available = useAiAvailable();
  const [at, setAt] = useState<{
    x: number;
    y: number;
    ai: boolean;
    bracket: string | null;
    link: LinkHit | null;
    split: boolean;
  } | null>(null);
  const aiRef = useRef(available);
  aiRef.current = available;
  const el = useRef<HTMLDivElement>(null);
  const sel = useRef<Selection | null>(null);

  useEffect(() => {
    if (!available) setAt((cur) => (cur?.ai ? null : cur));
  }, [available]);
  useEffect(() => {
    const onCtx = (e: MouseEvent): void => {
      const inEditor = (e.target as HTMLElement | null)?.closest(".editor-host .cm-content");
      if (!inEditor || e.shiftKey || e.defaultPrevented) return;
      // A file chip has its own menu.
      if ((e.target as HTMLElement).closest(".att-chip")) return;
      // The "Show AI in the note context menu" setting off: leave the browser's own menu alone, unless the caret is
      // on bracket text that is not a label yet.
      const ai = aiRef.current && getSettings().ai.quickAccess.contextMenu;
      const ed = getActiveEditor();
      const b =
        ed && !ed.isCodeMode() && !ed.isReadOnly() && !ed.isComposing()
          ? bracketAtCaret(ed.getLineView(), ed.getSelection(), editorLabelNames(ed))
          : null;
      // A right click on a note-link chip offers Open / Open in new window (also with AI off).
      const finitePoint = Number.isFinite(e.clientX) && Number.isFinite(e.clientY);
      const link =
        ed && finitePoint && !ed.isCodeMode() && e.target instanceof Element
          ? ed.noteLinkAtPoint(e.clientX, e.clientY, e.target)
          : null;
      // A right click on a heading line offers "Split into notes…" (also with AI off).
      const pos =
        ed && finitePoint && !ed.isCodeMode() && !ed.isReadOnly()
          ? ed.posAtCoords(e.clientX, e.clientY)
          : null;
      const split = pos !== null && isHeadingLine(ed!.getLineView(), pos);
      if (!ai && !b && !link && !split) return;
      e.preventDefault();
      sel.current = ed?.getSelection() ?? null;
      setAt({ x: e.clientX, y: e.clientY, ai, bracket: b?.name ?? null, link, split });
    };
    document.addEventListener("contextmenu", onCtx);
    return () => document.removeEventListener("contextmenu", onCtx);
  }, []);
  useEffect(() => {
    if (!at) return;
    el.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const away = (e: Event): void => {
      if (!el.current?.contains(e.target as Node)) setAt(null);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [at]);

  if (!at) return null;
  const close = (): void => {
    setAt(null);
    document.querySelector<HTMLElement>(".editor-host .cm-content")?.focus();
  };
  const items = at.ai
    ? SKILL_COMMANDS.map((id) => getCommand(id)).filter((c) => c !== undefined)
    : [];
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
      {at.link !== null && (
        <>
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="editor-link-open"
            onClick={() => {
              const hit = at.link;
              setAt(null);
              if (hit) openLink(hit, { trail: true });
            }}
          >
            <span class="menu-label">{t("link.open", "Open")}</span>
          </button>
          {windowsAvailable() && (
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              data-testid="editor-link-open-window"
              onClick={() => {
                const hit = at.link;
                setAt(null);
                if (hit) openLinkInWindow(hit); // straight from the click: the browser allows the pop-up
              }}
            >
              <span class="menu-label">{t("link.openWindow", "Open in new window")}</span>
            </button>
          )}
          <div role="separator" class="menu-sep" />
        </>
      )}
      {EDIT_ACTIONS.map((a) => (
        <button
          key={a.id}
          type="button"
          role="menuitem"
          class="menu-item"
          data-testid={`editor-menu-${a.id}`}
          onClick={() => {
            setAt(null);
            if (getActiveEditor()?.isComposing()) return; // never edit mid-composition
            void runEditAction(a.id, sel.current).then(() => getActiveEditor()?.focus());
          }}
        >
          <span class="menu-label">{a.label()}</span>
        </button>
      ))}
      {at.split && (
        <>
          <div role="separator" class="menu-sep" />
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="editor-menu-split"
            onClick={() => {
              setAt(null);
              void runCommand("note.split");
            }}
          >
            <span class="menu-label">{t("cmd.note.split", "Split into notes…")}</span>
          </button>
        </>
      )}
      {at.bracket !== null && (
        <>
          <div role="separator" class="menu-sep" />
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="editor-make-label"
            onClick={() => {
              setAt(null);
              const ed = getActiveEditor();
              if (ed && !ed.isComposing()) void runMakeLabel(ed).then(() => ed.focus());
            }}
          >
            <span class="menu-label">
              {t("cmd.label.make", 'Make "{name}" a label', { name: at.bracket })}
            </span>
          </button>
        </>
      )}
      {items.length > 0 && <div role="separator" class="menu-sep" />}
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
