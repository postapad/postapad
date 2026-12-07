// The Links view: wanted notes (links to titles that no note has), orphans (notes nothing links to) and duplicate
// titles (notes that make title links ambiguous). Rows come from the backlink index and the note index; no note text
// is read. The lists follow the notes store, so creating a wanted note removes its row at once.
import { useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { allEntries, canWrite, getNotesState, openNote } from "../../notes/store";
import { useNotes } from "../../notes/useNotes";
import { currentIndex } from "../../notes/backlinks";
import { createNoteForTitle, groupOfOpenNote } from "../../notes/red-link";
import { closeViews } from "../store";
import { buildLinkLists, type NoteRef } from "./model";
import "./links.css";

type Tab = "wanted" | "orphans" | "duplicates";

const labelOf = (n: NoteRef): string => (n.untitled ? t("sidebar.untitled", "Untitled") : n.title);

export function LinksView() {
  useLang();
  useNotes();
  const [tab, setTab] = useState<Tab>("wanted");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const lists = buildLinkLists(allEntries(), currentIndex(), { includeArchived });
  const indexed = getNotesState().indexed;

  const open = (id: string): void => {
    void openNote(id);
    closeViews();
  };
  const toggle = (key: string): void => {
    const next = new Set(expanded);
    if (!next.delete(key)) next.add(key);
    setExpanded(next);
  };
  const create = (key: string, title: string): void => {
    setBusy((cur) => new Set(cur).add(key));
    void createNoteForTitle(title, { group: groupOfOpenNote(), open: false })
      .catch((err: unknown) => console.warn("creating a wanted note failed", err))
      .finally(() =>
        setBusy((cur) => {
          const next = new Set(cur);
          next.delete(key);
          return next;
        }),
      );
  };

  const onKeyDown = (e: KeyboardEvent) => {
    const k = e.key;
    if (k !== "ArrowDown" && k !== "ArrowUp" && k !== "Home" && k !== "End") return;
    const buttons = [
      ...(e.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>(".links-open"),
    ];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    e.preventDefault();
    const next =
      k === "Home" ? 0 : k === "End" ? buttons.length - 1 : i + (k === "ArrowDown" ? 1 : -1);
    buttons[Math.min(Math.max(next, 0), buttons.length - 1)]?.focus();
  };

  const noteRow = (n: NoteRef, extra?: string) => (
    <li class="links-row" key={n.id} data-testid="links-note-row">
      <button
        type="button"
        class="links-open"
        data-testid="links-note-open"
        onClick={() => open(n.id)}
      >
        <span class="links-title">{labelOf(n)}</span>
        {n.archived && <span class="links-badge">{t("links.archived", "archived")}</span>}
        {(extra ?? n.group) !== "" && <span class="links-group">{extra ?? n.group}</span>}
      </button>
    </li>
  );

  const tabButton = (id: Tab, label: string, count: number) => (
    <button
      type="button"
      class="view-tab"
      role="tab"
      data-testid={`links-tab-${id}`}
      aria-selected={tab === id}
      aria-pressed={tab === id}
      onClick={() => setTab(id)}
    >
      {label} <span class="views-count">{count}</span>
    </button>
  );

  return (
    <div data-testid="links-view" onKeyDown={onKeyDown}>
      <div class="views-filters" role="tablist">
        {tabButton("wanted", t("links.wanted", "Wanted"), lists.wanted.length)}
        {tabButton("orphans", t("links.orphans", "Orphans"), lists.orphans.length)}
        {tabButton(
          "duplicates",
          t("links.duplicates", "Duplicate titles"),
          lists.duplicates.length,
        )}
        {tab === "orphans" && (
          <label class="views-hide">
            <input
              type="checkbox"
              data-testid="links-archived"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.currentTarget.checked)}
            />{" "}
            {t("links.includeArchived", "Include archived")}
          </label>
        )}
      </div>
      {!indexed && (
        <p class="views-empty" data-testid="links-reading">
          {t("links.reading", "Still reading notes; the lists may be incomplete.")}
        </p>
      )}
      {tab === "wanted" && (
        <>
          {lists.wanted.length === 0 && (
            <p class="views-empty" data-testid="links-wanted-empty">
              {t("links.wantedEmpty", "No link points at a missing note.")}
            </p>
          )}
          <ul class="views-list">
            {lists.wanted.map((w) => (
              <li key={w.key} data-testid="links-wanted-row" data-key={w.key}>
                <div class="links-row">
                  <button
                    type="button"
                    class="links-open"
                    data-testid="links-wanted-toggle"
                    aria-expanded={expanded.has(w.key)}
                    onClick={() => toggle(w.key)}
                  >
                    <span class="links-title">{w.target}</span>
                    <span class="links-badge" data-testid="links-wanted-count">
                      {w.notes.length === 1
                        ? t("links.linkedFrom.one", "1 note")
                        : t("links.linkedFrom", "{n} notes", { n: w.notes.length })}
                    </span>
                  </button>
                  {canWrite() && (
                    <button
                      type="button"
                      class="links-action"
                      data-testid="links-create"
                      disabled={busy.has(w.key)}
                      onClick={() => create(w.key, w.target)}
                    >
                      {t("link.createNote", "Create note")}
                    </button>
                  )}
                </div>
                {expanded.has(w.key) && (
                  <ul class="views-list links-sources" data-testid="links-sources">
                    {w.notes.map((n) => noteRow(n))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {tab === "orphans" && (
        <>
          {lists.orphans.length === 0 && (
            <p class="views-empty" data-testid="links-orphans-empty">
              {t("links.orphansEmpty", "Every note has a link to it.")}
            </p>
          )}
          <ul class="views-list" data-testid="links-orphans">
            {lists.orphans.map((n) => noteRow(n))}
          </ul>
        </>
      )}
      {tab === "duplicates" && (
        <>
          {lists.duplicates.length === 0 && (
            <p class="views-empty" data-testid="links-duplicates-empty">
              {t("links.duplicatesEmpty", "No two notes share a title.")}
            </p>
          )}
          {lists.duplicates.map((d) => (
            <section class="views-group" key={d.key} data-testid="links-duplicate-group">
              <h3 class="views-group-title">
                {d.title} <span class="views-count">{d.notes.length}</span>
              </h3>
              <ul class="views-list">{d.notes.map((n) => noteRow(n))}</ul>
            </section>
          ))}
        </>
      )}
    </div>
  );
}
