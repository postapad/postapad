// What a job card says about its input and its answer, beyond the text: how much of a long note was sent, a cut the
// server made, an answer stopped at the length limit (with Continue or a way to raise the limit), which wait ran out
// on a timeout, and the model's thinking while it streams. Plain text nodes only.
import type { AiJob, AiJobNotice, AiParamKey } from "@postapad/core";
import { t } from "../../i18n";
import { aiSettings } from "../gate";
import type { AiPanelActions } from "./actions";
import { continueRequest } from "./continue";

const fmt = (n: number): string => n.toLocaleString("en-US");
const minutes = (ms: number): string => fmt(Math.max(1, Math.round(ms / 60_000)));

/** The settings field that would let the answer go further. */
function lengthField(job: AiJob): AiParamKey {
  if (job.sent?.params?.maxOutputTokens !== undefined) return "maxOutputTokens";
  const kind = aiSettings().providers.find((p) => p.id === job.providerId)?.kind;
  // Ollama without a limit stops when its context window is full.
  return kind === "ollama" ? "contextLength" : "maxOutputTokens";
}

function SettingsButton(props: {
  job: AiJob;
  act: AiPanelActions;
  field: AiParamKey;
  model: boolean;
  label?: string;
  testid?: string;
}) {
  return (
    <button
      type="button"
      class="btn btn--sm"
      data-testid={props.testid ?? "ai-job-open-settings"}
      onClick={() => {
        props.act.openParams(props.job.id, props.field, props.model);
      }}
    >
      {props.label ?? t("ai.job.openSettings", "Open AI settings")}
    </button>
  );
}

function noticeText(n: AiJobNotice): string {
  switch (n.kind) {
    case "input-cut":
      return t(
        "ai.job.inputCut",
        "Only the first part of this note was sent ({sent} of {total} characters).",
        { sent: fmt(n.sent), total: fmt(n.total) },
      );
    case "server-cut":
      return t(
        "ai.job.serverCut",
        "The server dropped part of the input to fit its context window (it read {read} tokens of a {window}-token window). Raise the context length, or turn off truncation, in AI settings.",
        { read: fmt(n.promptTokens), window: fmt(n.contextLength) },
      );
    case "length-cut":
      return t("ai.job.lengthCut", "The answer was cut off at the length limit.");
    case "tools-off":
      return t(
        "ai.job.toolsOff",
        "This model is set not to look through your other notes, so it answered without them.",
      );
    case "web-off":
      return t(
        "ai.job.webOff",
        "Web search is not available for this provider right now, so it answered without the web.",
      );
  }
}

function LengthActions({ job, act }: { job: AiJob; act: AiPanelActions }) {
  const request = job.continuable === true && job.state === "done" ? continueRequest(job) : null;
  return (
    <span class="ai-notice-actions">
      {request && (
        <button
          type="button"
          class="btn btn--sm"
          data-testid="ai-job-continue"
          onClick={() => act.continueJob(job.id)}
        >
          {t("ai.job.continue", "Continue")}
        </button>
      )}
      <SettingsButton
        job={job}
        act={act}
        field={lengthField(job)}
        model
        testid="ai-job-raise-limit"
        label={t("ai.job.raiseLimit", "Run again with a higher limit")}
      />
    </span>
  );
}

/** Notices about the input and the answer. */
export function JobNotices({ job, act }: { job: AiJob; act: AiPanelActions }) {
  const notices = job.notices ?? [];
  // A cut answer that failed as a suggestion says so in the error line already.
  const lengthInError = job.state === "error";
  return (
    <>
      {job.part && (
        <div class="ai-card-meta" data-testid="ai-job-part">
          {t("ai.job.part", "Part {i} of {n}", {
            i: String(job.part.index + 1),
            n: String(job.part.count),
          })}
        </div>
      )}
      {notices.map((n) => {
        if (n.kind === "length-cut" && lengthInError) return null;
        return (
          <div class="ai-notice" data-testid={`ai-job-notice-${n.kind}`} key={n.kind}>
            <span>{noticeText(n)}</span>
            {n.kind === "input-cut" && !n.canSplit && (
              <span>
                {t(
                  "ai.job.noSplit",
                  "This task works on one piece of text, so it can't go through a long note in parts.",
                )}
              </span>
            )}
            {n.kind === "server-cut" && (
              <SettingsButton job={job} act={act} field="contextLength" model />
            )}
            {n.kind === "length-cut" && <LengthActions job={job} act={act} />}
          </div>
        );
      })}
    </>
  );
}

/** The error line, in words that say what happened and where to change it. */
export function JobError({ job, act }: { job: AiJob; act: AiPanelActions }) {
  const e = job.error;
  if (!e) return null;
  let text = e.message;
  let action = null;
  if (e.kind === "unsupported" && job.skillId === "find-links") {
    text = t("ai.error.noTools", "This model can't explore your notes.");
  } else if (e.kind === "timeout" && e.wait) {
    text =
      e.wait.which === "first-byte"
        ? t(
            "ai.job.timeoutStart",
            "The server didn't start answering within {min} minutes. You can wait longer: change “Wait for the answer to start” in AI settings.",
            { min: minutes(e.wait.ms) },
          )
        : t(
            "ai.job.timeoutIdle",
            "The answer paused for more than {min} minutes. You can wait longer: change “Wait when the answer pauses” in AI settings.",
            { min: minutes(e.wait.ms) },
          );
    action = (
      <SettingsButton
        job={job}
        act={act}
        field={e.wait.which === "first-byte" ? "startTimeout" : "idleTimeout"}
        model={false}
      />
    );
  } else if (e.kind === "context-length" && e.tokens) {
    text = t(
      "ai.job.contextFull",
      "The input is too long for the model's context window: it needs {input} tokens and the window has {window}. Raise the context length in AI settings.",
      { input: fmt(e.tokens.input), window: fmt(e.tokens.context) },
    );
    action = <SettingsButton job={job} act={act} field="contextLength" model />;
  } else if (job.notices?.some((n) => n.kind === "length-cut")) {
    text = t("ai.job.lengthCut", "The answer was cut off at the length limit.");
    action = <LengthActions job={job} act={act} />;
  }
  return (
    <div class="ai-error-row">
      <p class="ai-error" role="alert" data-testid="ai-job-error">
        {text}
      </p>
      {action}
    </div>
  );
}

/** The model's thinking: collapsed, with a live count while it streams. */
export function JobReasoning({ job }: { job: AiJob }) {
  if (job.thinking === "") return null;
  const live = job.state === "running" && job.text === "";
  return (
    <details class="ai-details" data-testid="ai-job-reasoning">
      <summary data-testid="ai-job-reasoning-summary">
        {live
          ? t("ai.job.thinking", "Thinking… {n} characters", { n: fmt(job.thinking.length) })
          : t("ai.reasoning", "Reasoning")}
      </summary>
      <div class="ai-text ai-text--muted">{job.thinking}</div>
    </details>
  );
}
