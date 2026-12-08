// The AI panel's content, shared by the docked panel (AiPanel.tsx) and the panel's own window (window.tsx): the job
// cards, the running count and the "Move to" menu. Text is always rendered as text nodes (never innerHTML). Every
// button goes through `AiPanelActions`, so this module needs nothing of the main window.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { isJobFinished, type AiJob, type AiPanelPosition } from "@postapad/core";
import { t } from "../../i18n";
import { Icon, type IconName } from "../../icons/Icon";
import { isComposingKey } from "../../ime-key";
import { SuggestionCard } from "../suggest/SuggestionCard";
import type { AiPanelActions } from "./actions";
import { ChainStages, chainTitle } from "./ChainStages";
import { JobError, JobNotices, JobReasoning } from "./JobNotices";
import { SentLayers } from "./SentLayers";
import { WebSources } from "../chat/MessageView";

const STATUS_LABEL: Record<AiJob["state"], () => string> = {
  queued: () => t("ai.status.queued", "Queued"),
  running: () => t("ai.status.running", "Running"),
  done: () => t("ai.status.done", "Done"),
  error: () => t("ai.status.failed", "Failed"),
  cancelled: () => t("ai.status.cancelled", "Cancelled"),
};

/** The first line of the user's prompt, as the card title. */
export function jobTitle(job: AiJob): string {
  if (job.chain?.kind === "parent") return chainTitle(job);
  if (job.skillId === "chat-insert") return t("ai.chat.insertJob", "Insert from chat");
  const first = job.sent?.messages.find((m) => m.role === "user")?.content ?? "";
  const line = first.split("\n---\n")[0]!.replace(/\s+/g, " ").trim();
  return line.length > 90 ? `${line.slice(0, 89)}…` : line || job.skillId;
}

function JobCard({
  job,
  all,
  unseen,
  act,
  disabled,
}: {
  job: AiJob;
  all: readonly AiJob[];
  unseen: boolean;
  act: AiPanelActions;
  disabled: boolean;
}) {
  const finished = isJobFinished(job);
  // A reply that was read into a suggestion shows as that suggestion; its raw text stays one click away.
  const parsed = job.suggestion !== null && job.suggestion.kind !== "text";
  return (
    <li
      class="ai-card"
      data-testid="ai-job"
      data-state={job.state}
      data-unseen={unseen ? "true" : "false"}
    >
      <div class="ai-card-head">
        <span class="ai-status" data-testid="ai-job-status" data-state={job.state}>
          {STATUS_LABEL[job.state]()}
        </span>
        <span class="ai-card-title" data-testid="ai-job-title" title={jobTitle(job)}>
          {jobTitle(job)}
        </span>
        {unseen && <span class="ai-new">{t("ai.new", "New")}</span>}
      </div>
      {job.chain?.kind === "parent" ? (
        <ChainStages job={job} all={all} />
      ) : (
        <div class="ai-card-meta">
          {job.providerId} · {job.model}
        </div>
      )}
      <JobError job={job} act={act} />
      <JobNotices job={job} act={act} />
      {!parsed && (job.text !== "" || job.state === "running") && (
        <div
          class="ai-text"
          data-testid="ai-job-text"
          aria-live={job.state === "running" ? "polite" : "off"}
        >
          {job.text}
        </div>
      )}
      {job.web && <WebSources web={job.web} />}
      <fieldset class="ai-card-controls" disabled={disabled}>
        <SuggestionCard job={job} act={act} />
        {parsed && job.text !== "" && (
          <details class="ai-details" data-testid="ai-job-raw">
            <summary>{t("ai.rawReply", "Raw reply")}</summary>
            <div class="ai-text ai-text--muted" data-testid="ai-job-raw-text">
              {job.text}
            </div>
          </details>
        )}
        <JobReasoning job={job} />
        {job.sent && (
          <details class="ai-details" data-testid="ai-job-sent">
            <summary>{t("ai.sent", "What was sent")}</summary>
            <SentLayers layers={job.sent.layers} />
            <pre class="ai-sent" data-testid="ai-job-sent-body">
              {JSON.stringify(job.sent, null, 2)}
            </pre>
          </details>
        )}
        <div class="ai-card-actions">
          {!finished && (
            <button
              type="button"
              class="btn btn--sm"
              data-testid="ai-job-cancel"
              onClick={() => act.cancel(job.id)}
            >
              {t("ai.cancel", "Cancel")}
            </button>
          )}
          {job.state === "error" &&
            job.error?.kind === "unsupported" &&
            job.skillId === "find-links" && (
              <button
                type="button"
                class="btn btn--sm"
                data-testid="ai-job-run-plain"
                onClick={() => act.runPlain(job.id)}
              >
                {t("ai.runWithoutExplore", "Run without exploring")}
              </button>
            )}
          {(job.state === "error" || job.state === "cancelled") && !job.chain && (
            <button
              type="button"
              class="btn btn--sm"
              data-testid="ai-job-retry"
              onClick={() => act.retry(job.id)}
            >
              {t("ai.retry", "Retry")}
            </button>
          )}
          {finished && (
            <button
              type="button"
              class="btn btn--sm btn--ghost"
              data-testid="ai-job-remove"
              onClick={() => act.remove(job.id)}
            >
              {t("ai.remove", "Remove")}
            </button>
          )}
        </div>
      </fieldset>
    </li>
  );
}

/** The scrolling part of the panel: the disclosure line and the job cards (newest first). */
export function AiPanelBody({
  jobs,
  unseen,
  act,
  disabled = false,
}: {
  jobs: readonly AiJob[];
  unseen: ReadonlySet<string>;
  act: AiPanelActions;
  disabled?: boolean;
}) {
  return (
    <div class="ai-body" data-testid="ai-body">
      <p class="ai-disclosure">
        {t("ai.disclosure", "Only the content you choose is sent to the provider you set up.")}
      </p>
      {jobs.length === 0 ? (
        <p class="ai-empty" data-testid="ai-empty">
          {t("ai.panel.empty", "No AI tasks yet.")}
        </p>
      ) : (
        <ul class="ai-list" data-testid="ai-list">
          {jobs
            .filter((j) => j.chain?.kind !== "stage")
            .map((j) => (
              <JobCard
                key={j.id}
                job={j}
                all={jobs}
                unseen={unseen.has(j.id)}
                act={act}
                disabled={disabled}
              />
            ))}
        </ul>
      )}
    </div>
  );
}

/** "3 running", or nothing. */
export function RunningCount({ jobs }: { jobs: readonly AiJob[] }) {
  const running = jobs.filter((j) => !isJobFinished(j) && j.chain?.kind !== "stage").length;
  return (
    <span class="ai-count" data-testid="ai-running-count">
      {running > 0 ? t("ai.panel.running", "{n} running", { n: running }) : ""}
    </span>
  );
}

interface MoveChoice {
  to: AiPanelPosition;
  icon: IconName;
  label: () => string;
}
const MOVE_CHOICES: readonly MoveChoice[] = [
  { to: "bottom", icon: "panelBottom", label: () => t("ai.move.bottom", "Under the editor") },
  { to: "right", icon: "panelRight", label: () => t("ai.move.right", "Right sidebar") },
  { to: "window", icon: "popout", label: () => t("ai.move.window", "Separate window") },
];

/**
 * The panel's "Move to" button and its menu. The menu is fixed to the window (so a panel that scrolls or sits at the
 * bottom of the window never cuts it off) and opens upwards when there is no room below.
 */
export function MovePanelMenu({
  current,
  onMove,
  windowOk,
  rightOk = true,
}: {
  current: AiPanelPosition;
  onMove: (to: AiPanelPosition) => void;
  windowOk: boolean;
  /** False in a narrow window: there is no room for the column there. */
  rightOk?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = pop.current;
    const b = button.current;
    if (!open || !el || !b) return;
    const r = b.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    const up = below < el.offsetHeight + 8 && r.top > below;
    el.style.top = up ? "" : `${Math.round(r.bottom + 4)}px`;
    el.style.bottom = up ? `${Math.round(window.innerHeight - r.top + 4)}px` : "";
    el.style.left = `${Math.round(Math.max(8, Math.min(r.right - el.offsetWidth, window.innerWidth - el.offsetWidth - 8)))}px`;
    el.querySelector<HTMLElement>('[role="menuitemradio"]:not([disabled])')?.focus();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onResize = () => setOpen(false);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);
  const onKey = (e: KeyboardEvent) => {
    if (isComposingKey(e)) return;
    if (e.key === "Escape" && open) {
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
      return;
    }
    if (!open || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const items = [
      ...(pop.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]:not([disabled])') ??
        []),
    ];
    if (items.length === 0) return;
    e.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "ArrowDown" ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
    items[next]!.focus();
  };
  const choices = MOVE_CHOICES.filter(
    (c) => (c.to !== "window" || windowOk) && (c.to !== "right" || rightOk),
  );
  return (
    <div class="ai-move" ref={root} onKeyDown={onKey}>
      <button
        type="button"
        class="btn btn--ghost btn--sm btn--icon"
        ref={button}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("ai.move.label", "Move AI panel")}
        title={t("ai.move.label", "Move AI panel")}
        data-testid="ai-move"
        onClick={() => setOpen(!open)}
      >
        <Icon
          name={
            current === "right" ? "panelRight" : current === "window" ? "popout" : "panelBottom"
          }
        />
      </button>
      {open && (
        <div
          ref={pop}
          class="ai-move-menu menu-pop"
          role="menu"
          aria-label={t("ai.move.label", "Move AI panel")}
          data-testid="ai-move-menu"
        >
          {choices.map((c) => (
            <button
              key={c.to}
              type="button"
              role="menuitemradio"
              aria-checked={c.to === current}
              class="menu-item"
              data-testid={`ai-move-${c.to}`}
              onClick={() => {
                setOpen(false);
                if (c.to !== current)
                  onMove(c.to); // synchronous: a window opens only straight from the click
                else button.current?.focus();
              }}
            >
              <Icon name={c.icon} size="sm" />
              <span class="menu-label">{c.label()}</span>
              <span class="menu-check" aria-hidden="true">
                {c.to === current ? "✓" : ""}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
