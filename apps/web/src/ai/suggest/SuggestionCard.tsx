// The suggestion part of a job card in the AI panel: what the job proposes, with Accept / Reject while it waits and
// the answer afterwards. Text only (never innerHTML). A text edit is reviewed inline in its note; its card offers the
// same buttons. The buttons go through the panel's actions, so the card works the same in the panel's own window.
import type { AiJob, AiSuggestion } from "@postapad/core";
import { t } from "../../i18n";
import type { AiPanelActions } from "../panel/actions";
import { TitleOffer } from "../title/TitleOffer";
import { isPending } from "./pending";

function Body({ s, act }: { s: AiSuggestion; act: AiPanelActions }) {
  const noteName = (id: string): string => {
    const title = act.noteTitle(id);
    return title ? title : t("sidebar.untitled", "Untitled");
  };
  switch (s.kind) {
    case "text-edit":
      return (
        <p class="ai-sugg-line">
          {t("ai.suggest.editIn", "Edit suggested in “{note}”", { note: noteName(s.noteId) })}
        </p>
      );
    case "labels":
      return (
        <ul class="ai-sugg-items" data-testid="ai-sugg-items">
          {s.add.map((n) => (
            <li key={`+${n}`}>{t("ai.suggest.addLabel", "Add label [{name}]", { name: n })}</li>
          ))}
          {s.remove.map((n) => (
            <li key={`-${n}`}>
              {t("ai.suggest.resolveLabel", "Resolve label [{name}]", { name: n })}
            </li>
          ))}
          {s.move !== undefined && (
            <li>
              {s.move === ""
                ? t("ai.suggest.ungroup", "Move out of its group")
                : t("ai.suggest.moveTo", "Move to group “{group}”", { group: s.move })}
            </li>
          )}
        </ul>
      );
    case "links":
      return (
        <ul class="ai-sugg-items" data-testid="ai-sugg-items">
          {s.links.map((l, i) => (
            <li key={i}>
              {t("ai.suggest.link", "“{from}” → “{to}”: {reason}", {
                from: noteName(l.fromNoteId),
                to: noteName(l.toNoteId),
                reason: l.reason,
              })}
            </li>
          ))}
        </ul>
      );
    case "new-note":
      return (
        <div class="ai-sugg-note">
          <p class="ai-sugg-line">
            {t("ai.suggest.newNote", "New note “{title}”", { title: s.title })}
          </p>
          <div class="ai-text">{s.body}</div>
        </div>
      );
    case "title":
      return <p class="ai-sugg-line">{t("ai.suggest.titleFor", "Title ideas for this note")}</p>;
    case "text":
      return null;
  }
}

export function SuggestionCard({ job, act }: { job: AiJob; act: AiPanelActions }) {
  const s = job.suggestion;
  if (!s || s.kind === "text") return null;
  if (s.kind === "title" && isPending(job)) {
    return (
      <div class="ai-sugg" data-testid="ai-suggestion" data-kind="title">
        <Body s={s} act={act} />
        <TitleOffer job={job} s={s} variant="card" act={act} />
      </div>
    );
  }
  return (
    <div class="ai-sugg" data-testid="ai-suggestion" data-kind={s.kind}>
      <Body s={s} act={act} />
      {isPending(job) ? (
        <div class="ai-card-actions">
          <button
            type="button"
            class="btn btn--sm btn--primary"
            data-testid="ai-sugg-accept"
            onClick={() => act.accept(job.id)}
          >
            {t("ai.suggest.accept", "Accept")}
          </button>
          <button
            type="button"
            class="btn btn--sm"
            data-testid="ai-sugg-reject"
            onClick={() => act.reject(job.id)}
          >
            {t("ai.suggest.reject", "Reject")}
          </button>
        </div>
      ) : (
        <p
          class="ai-sugg-decision"
          data-testid="ai-sugg-decision"
          data-decision={job.decision ?? ""}
        >
          {job.decision === "accepted"
            ? t("ai.suggest.accepted", "Accepted")
            : t("ai.suggest.rejected", "Rejected")}
        </p>
      )}
    </div>
  );
}
