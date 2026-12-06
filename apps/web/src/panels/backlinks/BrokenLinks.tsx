// The open note's own links that do not resolve: missing, in the trash, or ambiguous. Text nodes only.
// Nothing is rewritten unless the user presses "Link to this note" on one candidate.
import type { OutgoingProblem } from "@postapad/core";
import { useState } from "preact/hooks";
import { t } from "../../i18n";
import { getActiveEditor } from "../../editor/commands";
import { canWrite, getEntry, openNote } from "../../notes/store";
import { createNoteForTitle } from "../../notes/red-link";
import { planIdRewrite } from "./rewrite";

export interface BrokenLinksProps {
  /** The open note (the links belong to it). */
  noteId: string;
  problems: readonly OutgoingProblem[];
  /** Context line of a link of the open note ("" until its text is read). */
  contextOf: (from: number, to: number) => string;
}

const titleOf = (key: string): string => {
  const e = getEntry(key);
  return !e || e.untitled ? t("sidebar.untitled", "Untitled") : e.title;
};

const stateLabel = (s: OutgoingProblem["state"]): string =>
  s === "missing"
    ? t("backlinks.state.missing", "No note found")
    : s === "trashed"
      ? t("backlinks.state.trashed", "In the trash")
      : t("backlinks.state.ambiguous", "Several notes match");

/** Replaces the title link with an id link in the open editor: one undo step. */
async function linkTo(p: OutgoingProblem, targetKey: string): Promise<void> {
  const ed = getActiveEditor();
  if (!ed) return;
  if (ed.isComposing()) await ed.commitComposition();
  const edit = planIdRewrite(ed.getValue(), p.link, targetKey);
  if (edit) ed.applyEdit(edit);
}

export function BrokenLinks({ noteId, problems, contextOf }: BrokenLinksProps) {
  const writable = getEntry(noteId)?.readOnly === false && getActiveEditor() !== null;
  return (
    <section
      class="backlinks-broken"
      data-testid="broken-links"
      aria-label={t("backlinks.broken", "Broken links")}
    >
      <div class="backlinks-head">
        <h3 class="backlinks-subtitle">{t("backlinks.broken", "Broken links")}</h3>
        <span class="backlinks-count" data-testid="broken-count">
          {problems.length}
        </span>
      </div>
      <ul class="backlinks-list" data-testid="broken-list">
        {problems.map((p) => {
          const ctx = contextOf(p.link.from, p.link.to);
          const canChoose = writable && p.state === "ambiguous" && p.link.target.kind === "title";
          return (
            <li
              key={p.link.from}
              class="backlinks-item backlinks-problem"
              data-testid="broken-link"
              data-state={p.state}
            >
              <span class="backlinks-state" data-testid="broken-state">
                {stateLabel(p.state)}
              </span>
              {ctx !== "" && (
                <span class="backlinks-context" data-testid="broken-context">
                  {ctx}
                </span>
              )}
              {p.state === "missing" && p.link.target.kind === "title" && canWrite() && (
                <CreateButton title={p.link.target.title} group={getEntry(noteId)?.group ?? ""} />
              )}
              {p.keys.length > 0 && (
                <ul class="backlinks-candidates">
                  {p.keys.map((k) => (
                    <li key={k} class="backlinks-candidate" data-testid="broken-candidate">
                      <span class="backlinks-note">{titleOf(k)}</span>
                      <button
                        type="button"
                        class="backlinks-action"
                        data-testid="broken-open"
                        onClick={() => void openNote(k)}
                      >
                        {t("backlinks.openTarget", "Open")}
                      </button>
                      {canChoose && (
                        <button
                          type="button"
                          class="backlinks-action"
                          data-testid="broken-choose"
                          onClick={() => void linkTo(p, k)}
                        >
                          {t("backlinks.chooseTarget", "Link to this note")}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** "Create note" for a red link: makes the note with that title (the link then resolves) and keeps this note open. */
function CreateButton({ title, group }: { title: string; group: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      class="backlinks-action"
      data-testid="broken-create"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void createNoteForTitle(title, { group, open: false })
          .catch((err: unknown) => console.warn("creating a note from a broken link failed", err))
          .finally(() => setBusy(false));
      }}
    >
      {t("link.createNote", "Create note")}
    </button>
  );
}
