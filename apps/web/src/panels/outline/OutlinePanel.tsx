// Outline panel: the headings of the open note as a table of contents. A click puts the caret at the heading and
// scrolls it into view; the heading the caret is under is marked. Text nodes only (never innerHTML). The panel
// follows the editor from its own change events (no timer) and never takes focus while the user types.
import { useEffect, useRef, useState } from "preact/hooks";
import { noteOutline, type OutlineItem } from "@postapad/core";
import { PaneMenuButton } from "../../shell/pane-menu";
import { t, useLang } from "../../i18n";
import { getActiveEditor, subscribeActiveEditor } from "../../editor/commands";
import type { EditorAdapter } from "../../editor/adapter";
import { useNotes } from "../../notes/useNotes";
import { showToast } from "../../shell/toast";
import { activeHeading, headingLink, indentSteps } from "./model";
import { isOutlineVisible, setOutlineVisible, subscribeOutlinePanel } from "./store";
import { useSlidingMarker, useStaggerIn } from "../../motion-content/motion";
import "./outline.css";

interface Snapshot {
  items: readonly OutlineItem[];
  pos: number;
  code: boolean;
}
const EMPTY: Snapshot = { items: [], pos: 0, code: false };

function useVisible(): boolean {
  const [, set] = useState(0);
  useEffect(() => subscribeOutlinePanel(() => set((n) => n + 1)), []);
  return isOutlineVisible();
}

function useEditor(): EditorAdapter | null {
  const [, set] = useState(0);
  useEffect(() => subscribeActiveEditor(() => set((n) => n + 1)), []);
  return getActiveEditor();
}

/** The headings and caret of `ed`, kept up to date while `on`. The text is parsed again only when it changed. */
function useSnapshot(ed: EditorAdapter | null, on: boolean, noteId: string | null): Snapshot {
  const [snap, setSnap] = useState<Snapshot>(EMPTY);
  useEffect(() => {
    if (!on || !ed) {
      setSnap(EMPTY);
      return;
    }
    let text: string | null = null;
    let items: readonly OutlineItem[] = [];
    const update = () => {
      const code = ed.isCodeMode();
      const view = code ? "" : ed.getLineView();
      if (view !== text) {
        text = view;
        items = code ? [] : noteOutline(view);
      }
      const pos = ed.getSelection().from;
      setSnap((prev) =>
        prev.items === items && prev.pos === pos && prev.code === code
          ? prev
          : { items, pos, code },
      );
    };
    update();
    const offs = [ed.onChange(update), ed.onSelectionChange(update), ed.onCodeModeChange(update)];
    return () => offs.forEach((off) => off());
  }, [ed, on, noteId]);
  return snap;
}

async function copyLink(noteId: string, item: OutlineItem): Promise<void> {
  try {
    await navigator.clipboard.writeText(headingLink(noteId, item));
    showToast(t("outline.copied", "Link to the heading copied."));
  } catch {
    showToast(t("outline.copyFailed", "The link could not be copied."), undefined, 3000);
  }
}

export function OutlinePanel() {
  useLang();
  const visible = useVisible();
  const state = useNotes();
  const ed = useEditor();
  const id = state.selectedId;
  const { items, pos, code } = useSnapshot(ed, visible && id !== null, id);
  const root = useRef<HTMLElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // Cubical motion: headings fade in when the panel opens or shows another note; a pill slides to the current one.
  useStaggerIn(root, ".outline-row", id ?? "");
  useSlidingMarker(list, '.outline-item[aria-current="location"]');
  if (!visible) return null;

  const current = activeHeading(items, pos);
  const steps = indentSteps(items);

  const jump = (item: OutlineItem) => {
    if (!ed) return;
    ed.setSelection(item.from);
    ed.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const k = e.key;
    if (k !== "ArrowDown" && k !== "ArrowUp" && k !== "Home" && k !== "End") return;
    const buttons = [
      ...(e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>(".outline-item"),
    ];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    const next =
      k === "Home" ? 0 : k === "End" ? buttons.length - 1 : i + (k === "ArrowDown" ? 1 : -1);
    buttons[Math.min(Math.max(next, 0), buttons.length - 1)]?.focus();
  };

  return (
    <aside
      ref={root}
      class="outline-panel"
      data-testid="outline-panel"
      aria-label={t("outline.title", "Outline")}
      onKeyDown={onKeyDown}
    >
      <div class="outline-head dock-head">
        <h2 class="outline-title">{t("outline.title", "Outline")}</h2>
        <span class="outline-count" data-testid="outline-count">
          {items.length}
        </span>
        <PaneMenuButton pane="outline" />
        <button
          type="button"
          class="btn btn--ghost btn--sm dock-close"
          data-testid="outline-close"
          aria-label={t("outline.close", "Close outline")}
          onClick={() => setOutlineVisible(false)}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
      {id === null ? (
        <p class="outline-empty" data-testid="outline-empty">
          {t("outline.noNote", "Open a note to see its headings.")}
        </p>
      ) : code ? (
        <p class="outline-empty" data-testid="outline-empty">
          {t("outline.code", "A code note has no headings.")}
        </p>
      ) : items.length === 0 ? (
        <p class="outline-empty" data-testid="outline-empty">
          {t("outline.empty", "This note has no headings.")}
        </p>
      ) : (
        <ul class="outline-list" data-testid="outline-list" ref={list}>
          {items.map((item, i) => (
            <li key={item.from} class="outline-row" data-indent={Math.min(steps[i] ?? 0, 5)}>
              <button
                type="button"
                class="outline-item"
                data-testid="outline-item"
                data-level={item.level}
                aria-current={i === current ? "location" : undefined}
                title={item.text}
                onClick={() => jump(item)}
              >
                {item.text}
              </button>
              <button
                type="button"
                class="outline-copy"
                data-testid="outline-copy"
                aria-label={t("outline.copyLink", "Copy link to heading")}
                title={t("outline.copyLink", "Copy link to heading")}
                onClick={() => void copyLink(id, item)}
              >
                [[ ]]
              </button>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
