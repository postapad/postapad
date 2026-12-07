// A title suggestion with its answers: Use (the shown title), Other ideas (the alternatives and a field to edit the
// text first) and Dismiss. Used as the quiet bar above the editor and as the card in the AI panel. Nothing is written
// before Use (or Alt+Enter); a title applied from the open note is one undo step.
import { useState } from "preact/hooks";
import { cleanTitle, type AiJob, type AiSuggestion } from "@postapad/core";
import { isComposingKey } from "../../ime-key";
import { t } from "../../i18n";
import type { AiPanelActions } from "../panel/actions";
import { acceptSuggestion, rejectSuggestion } from "../suggest/suggestions";
import "./title.css";

type TitleSuggestion = Extract<AiSuggestion, { kind: "title" }>;

export function TitleOffer({
  job,
  s,
  variant,
  act,
}: {
  job: AiJob;
  s: TitleSuggestion;
  variant: "bar" | "card";
  /** The AI panel's actions (its own window sends them to the main window); the bar above the editor omits it. */
  act?: AiPanelActions;
}) {
  const [text, setText] = useState(s.titles[0] ?? "");
  const [more, setMore] = useState(false);
  const use = (): void => {
    if (act) act.acceptTitle(job.id, text);
    else void acceptSuggestion(job.id, undefined, { title: text });
  };
  const dismiss = (): void => {
    if (act) act.reject(job.id);
    else rejectSuggestion(job.id);
  };
  const cls = `ai-title ai-title--${variant}`;
  return (
    <div
      class={cls}
      role="group"
      aria-label={t("ai.title.label", "Suggested title")}
      data-testid={`ai-title-${variant}`}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !isComposingKey(e)) {
          e.preventDefault();
          e.stopPropagation();
          dismiss();
        }
      }}
    >
      <div class="ai-title-row">
        <span class="ai-title-label">{t("ai.title.label.colon", "Suggested title:")}</span>
        {more ? (
          <input
            class="ai-title-input"
            type="text"
            value={text}
            maxLength={120}
            autocomplete="off"
            spellcheck={false}
            aria-label={t("ai.title.edit", "Edit the title before using it")}
            data-testid="ai-title-input"
            onInput={(e) => setText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isComposingKey(e)) {
                e.preventDefault();
                use();
              }
            }}
          />
        ) : (
          <strong class="ai-title-text" data-testid="ai-title-text">
            {text}
          </strong>
        )}
        <span class="ai-title-actions">
          <button
            type="button"
            class="btn btn--sm btn--primary"
            data-testid="ai-title-use"
            disabled={cleanTitle(text) === ""}
            onClick={use}
          >
            {t("ai.title.use", "Use")}
          </button>
          <button
            type="button"
            class="btn btn--sm"
            aria-expanded={more}
            data-testid="ai-title-more"
            onClick={() => setMore(!more)}
          >
            {t("ai.title.more", "Other ideas")}
          </button>
          <button
            type="button"
            class="btn btn--sm"
            data-testid="ai-title-dismiss"
            onClick={dismiss}
          >
            {t("ai.title.dismiss", "Dismiss")}
          </button>
        </span>
      </div>
      {more && (
        <ul class="ai-title-ideas" data-testid="ai-title-ideas">
          {s.titles.map((title) => (
            <li key={title}>
              <button
                type="button"
                class="ai-title-idea"
                aria-pressed={text === title}
                data-testid="ai-title-idea"
                onClick={() => setText(title)}
              >
                {title}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
