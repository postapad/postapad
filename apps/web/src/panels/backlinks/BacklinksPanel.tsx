// Backlinks panel: the notes that link to the open note, each with the line the link sits on.
// Everything is rendered as text nodes, never innerHTML; a click opens the linking note in the app.
import { useEffect, useRef, useState } from "preact/hooks";
import { splitNoteSource } from "@postapad/core";
import { PaneMenuButton } from "../../shell/pane-menu";
import { t, useLang } from "../../i18n";
import { getEntry, getText, openNote } from "../../notes/store";
import { backlinksOf, brokenLinksOf } from "../../notes";
import { useNotes } from "../../notes/useNotes";
import { BrokenLinks } from "./BrokenLinks";
import { contextLine, readableSnippet } from "./context";
import { useStaggerIn } from "../../motion-content/motion";
import { isBacklinksVisible, setBacklinksVisible, subscribeBacklinksPanel } from "./store";
import "./backlinks.css";

/** Texts read for context lines, by note id; valid while the note's rev is the same. */
const texts = new Map<string, { rev: string; text: string }>();

function useVisible(): boolean {
  const [, set] = useState(0);
  useEffect(() => subscribeBacklinksPanel(() => set((n) => n + 1)), []);
  return isBacklinksVisible();
}

export function BacklinksPanel() {
  useLang();
  const visible = useVisible();
  const state = useNotes();
  const [, setLoaded] = useState(0);
  const id = state.selectedId;
  const root = useRef<HTMLElement>(null);
  useStaggerIn(root, ".backlinks-item", id ?? ""); // cubical motion: links fade in on open / another note
  const links = visible && id !== null ? backlinksOf(id) : [];
  const problems = visible && id !== null ? brokenLinksOf(id) : [];
  const sourceKey = [
    ...new Set([
      ...(problems.length > 0 && id !== null ? [id] : []),
      ...links.map((b) => b.source),
    ]),
  ]
    .map((s) => `${s}:${getEntry(s)?.rev ?? ""}`)
    .join("\n");

  useEffect(() => {
    let alive = true;
    for (const part of sourceKey === "" ? [] : sourceKey.split("\n")) {
      const [src, rev] = [part.slice(0, part.indexOf(":")), part.slice(part.indexOf(":") + 1)];
      if (texts.get(src)?.rev === rev) continue;
      void getText(src).then(
        (r) => {
          texts.set(src, { rev: r.rev, text: splitNoteSource(r.text).body });
          if (alive) setLoaded((n) => n + 1);
        },
        () => undefined, // gone meanwhile: the list follows the store
      );
    }
    return () => {
      alive = false;
    };
  }, [sourceKey]);

  if (!visible) return null;

  const onKeyDown = (e: KeyboardEvent) => {
    const k = e.key;
    if (k !== "ArrowDown" && k !== "ArrowUp" && k !== "Home" && k !== "End") return;
    const items = [
      ...(e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>("button"),
    ];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    const next =
      k === "Home" ? 0 : k === "End" ? items.length - 1 : i + (k === "ArrowDown" ? 1 : -1);
    items[Math.min(Math.max(next, 0), items.length - 1)]?.focus();
  };

  return (
    <aside
      ref={root}
      class="backlinks-panel"
      data-testid="backlinks-panel"
      onKeyDown={onKeyDown}
      aria-label={t("backlinks.title", "Backlinks")}
    >
      <div class="backlinks-head dock-head">
        <h2 class="backlinks-title">{t("backlinks.title", "Backlinks")}</h2>
        <span class="backlinks-count" data-testid="backlinks-count">
          {links.length}
        </span>
        <PaneMenuButton pane="backlinks" />
        <button
          type="button"
          class="btn btn--ghost btn--sm dock-close"
          data-testid="backlinks-close"
          aria-label={t("backlinks.close", "Close backlinks")}
          onClick={() => setBacklinksVisible(false)}
        >
          <span aria-hidden="true">×</span>
        </button>
      </div>
      {id === null ? (
        <p class="backlinks-empty" data-testid="backlinks-empty">
          {t("backlinks.noNote", "Open a note to see the notes that link to it.")}
        </p>
      ) : links.length === 0 ? (
        <p class="backlinks-empty" data-testid="backlinks-empty">
          {t("backlinks.empty", "No other note links to this note.")}
        </p>
      ) : (
        <ul class="backlinks-list" data-testid="backlinks-list">
          {links.map((b) => {
            const e = getEntry(b.source);
            const cached = texts.get(b.source);
            const ctx =
              e && cached?.rev === e.rev
                ? readableSnippet(contextLine(cached.text, b.link.from, b.link.to))
                : "";
            const title = !e || e.untitled ? t("sidebar.untitled", "Untitled") : e.title;
            return (
              <li key={`${b.source}:${b.link.from}`} class="backlinks-item">
                <button
                  type="button"
                  class="backlinks-open"
                  data-testid="backlink"
                  onClick={() => void openNote(b.source)}
                >
                  <span class="backlinks-note">{title}</span>
                  {ctx !== "" && (
                    <span class="backlinks-context" data-testid="backlink-context">
                      {ctx}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {id !== null && problems.length > 0 && (
        <BrokenLinks
          noteId={id}
          problems={problems}
          contextOf={(from, to) => {
            const cached = texts.get(id);
            return cached && cached.rev === getEntry(id)?.rev
              ? contextLine(cached.text, from, to)
              : "";
          }}
        />
      )}
    </aside>
  );
}
