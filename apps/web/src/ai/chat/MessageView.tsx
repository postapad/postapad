// One message of a chat. Text is always rendered as text nodes and citation chips (never innerHTML); links in an
// answer stay plain text. Thinking and tool steps are collapsed; notices say what was cut, stopped or failed.
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import {
  parseCitations,
  citationsToLinks,
  webHost,
  type AiChatCitation,
  type AiWebResult,
} from "@postapad/core";
import { getPlatform } from "../../platform";
import { t } from "../../i18n";
import type { ChatActions, ChatMessageView } from "./types";
import { SentLayers, layersOfSent } from "../panel/SentLayers";

/** `[web:N]` markers in answer text written as small numbers that match the source chips (text nodes only). */
function withWebRefs(nodes: ComponentChildren[]): ComponentChildren[] {
  const out: ComponentChildren[] = [];
  nodes.forEach((n, k) => {
    if (typeof n !== "string") {
      out.push(n);
      return;
    }
    n.split(/(\[web:\d{1,3}\])/u).forEach((part, i) => {
      const m = /^\[web:(\d{1,3})\]$/u.exec(part);
      if (m)
        out.push(
          <sup class="chat-webref" key={`w${k}-${i}`} data-testid="chat-web-ref">
            {m[1]}
          </sup>,
        );
      else if (part !== "") out.push(part);
    });
  });
  return out;
}

/** The pages the answer used, as chips (host and title) that open outside the app; the cited ones come first. */
export function WebSources({ web }: { web: AiWebResult }) {
  const list = web.sources.map((s, i) => ({ s, n: i + 1 }));
  const shown = [...list.filter((x) => x.s.cited), ...list.filter((x) => !x.s.cited)];
  return (
    <div class="chat-web-sources" data-testid="chat-web-sources">
      {web.queries.length > 0 && (
        <details class="ai-details" data-testid="chat-web-queries">
          <summary>
            {t("ai.chat.webSearched", "Searched the web ({n})", { n: web.queries.length })}
          </summary>
          <ul class="chat-steps">
            {web.queries.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ul>
        </details>
      )}
      {shown.length > 0 && (
        <div class="chat-chips">
          {shown.map(({ s, n }) => (
            <a
              key={s.url}
              class={`chat-chip chat-web-chip${s.cited ? "" : " chat-chip--unverified"}`}
              data-testid="chat-web-chip"
              data-cited={s.cited ? "true" : "false"}
              href={s.url}
              target="_blank"
              rel="noopener noreferrer"
              title={
                s.snippet === ""
                  ? s.title
                  : `${s.title}
${s.snippet}`
              }
              onClick={(e) => {
                e.preventDefault();
                void getPlatform().openExternal(s.url);
              }}
            >
              <span class="chat-web-n">{n}</span> {webHost(s.url)} · {s.title}
            </a>
          ))}
        </div>
      )}
      {web.errors.length > 0 && (
        <div class="ai-notice" data-testid="chat-web-error">
          {t(
            "ai.chat.webError",
            "A web search did not work ({codes}). The answer may not use the web.",
            {
              codes: web.errors.join(", "),
            },
          )}
        </div>
      )}
    </div>
  );
}

const fmt = (n: number): string => n.toLocaleString("en-US");

/** The text with `[cite:...]` spans written as chips: verified ones open the note, the rest say why they are unverified. */
export function renderAnswer(
  text: string,
  citations: readonly AiChatCitation[] | undefined,
  act: Pick<ChatActions, "openCite">,
): ComponentChildren[] {
  if (!citations || citations.length === 0) return [text];
  const byFrom = new Map(citations.map((c) => [c.from, c]));
  const out: ComponentChildren[] = [];
  let at = 0;
  for (const p of parseCitations(text)) {
    const c = byFrom.get(p.from);
    if (c?.noteId !== p.noteId) continue;
    out.push(text.slice(at, p.from));
    at = p.to;
    if (c.status === "verified") {
      out.push(
        <button
          type="button"
          class="chat-chip"
          data-testid="chat-cite"
          data-status="verified"
          key={p.from}
          title={c.quote ?? ""}
          onClick={() => act.openCite(c.noteId, c.quote)}
        >
          {c.title || t("sidebar.untitled", "Untitled")}
        </button>,
      );
    } else {
      out.push(
        <button
          type="button"
          class="chat-chip chat-chip--unverified"
          data-testid="chat-cite"
          data-status={c.status}
          key={p.from}
          title={
            c.status === "not-read"
              ? t(
                  "ai.chat.cite.notRead",
                  "The AI did not read this note, so this source is unverified.",
                )
              : t(
                  "ai.chat.cite.noQuote",
                  "The quoted words are not in the text the AI read, so this source is unverified.",
                )
          }
          onClick={() => act.openCite(c.noteId, null)}
        >
          {t("ai.chat.cite.unverified", "unverified")}
        </button>,
      );
    }
  }
  out.push(text.slice(at));
  return out;
}

function stepsSummary(steps: NonNullable<ChatMessageView["steps"]>): string {
  const reads = steps.filter((s) => s.name === "read_note" && s.status === "ok").length;
  const searches = steps.filter((s) => s.name !== "read_note").length;
  return t("ai.chat.steps", "Read {reads} notes, {searches} searches", { reads, searches });
}

/** "What was sent": inline when this window has it, else fetched from the main window when first opened. */
function SentDetails({ m, act }: { m: ChatMessageView; act: ChatActions }) {
  const [fetched, setFetched] = useState<string | null | undefined>(undefined);
  const text = m.sent ?? fetched;
  return (
    <details
      class="ai-details"
      data-testid="chat-sent"
      onToggle={(e) => {
        if (!e.currentTarget.open || m.sent !== undefined || fetched !== undefined) return;
        void act.loadSent(m.chatId, m.seq).then(setFetched);
      }}
    >
      <summary>{t("ai.sent", "What was sent")}</summary>
      <SentLayers layers={layersOfSent(text ?? undefined)} />
      <pre class="ai-sent" data-testid="chat-sent-body">
        {text ?? (fetched === null ? t("ai.chat.sentGone", "Not available any more.") : "…")}
      </pre>
      {m.steps && m.steps.length > 0 && (
        <p class="chat-note">
          {t(
            "ai.chat.sentExplore",
            "The AI also read other notes while answering; they are listed under its steps, not here.",
          )}
        </p>
      )}
    </details>
  );
}

export function MessageView({
  m,
  last,
  act,
  canInsert,
  busy,
}: {
  m: ChatMessageView;
  last: boolean;
  act: ChatActions;
  canInsert: boolean;
  busy: boolean;
}) {
  if (m.role === "user") {
    return (
      <li class="chat-msg chat-msg--user" data-testid="chat-msg" data-role="user" data-seq={m.seq}>
        <div class="chat-text" data-testid="chat-msg-text">
          {m.text}
        </div>
        {(m.attachments ?? []).map((a) => (
          <div class="chat-attached" key={a.noteId} data-testid="chat-attached">
            {t("ai.chat.attached", "Attached: {title}", {
              title: a.title || t("sidebar.untitled", "Untitled"),
            })}
          </div>
        ))}
      </li>
    );
  }
  const streaming = m.state === "streaming";
  const notices = m.notices ?? [];
  const copy = (): void => {
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(citationsToLinks(m.text, m.citations)))
      .catch(() => undefined);
  };
  return (
    <li
      class="chat-msg chat-msg--ai"
      data-testid="chat-msg"
      data-role="assistant"
      data-seq={m.seq}
      data-state={m.state}
    >
      {m.model && (
        <div class="chat-meta" data-testid="chat-msg-model">
          {m.providerId ? `${m.providerId} · ` : ""}
          {m.model}
        </div>
      )}
      {m.thinking !== undefined && m.thinking !== "" && (
        <details class="ai-details" data-testid="chat-thinking">
          <summary>
            {streaming && m.text === ""
              ? t("ai.chat.thinkingLive", "Thinking… {n} characters", { n: fmt(m.thinking.length) })
              : t("ai.chat.thinking", "Thinking")}
          </summary>
          <div class="chat-text chat-text--muted">{m.thinking}</div>
        </details>
      )}
      {(m.text !== "" || streaming) && (
        <div class="chat-text" data-testid="chat-msg-text" aria-live={streaming ? "polite" : "off"}>
          {withWebRefs(renderAnswer(m.text, m.citations, act))}
        </div>
      )}
      {m.web && <WebSources web={m.web} />}
      {m.state === "stopped" && (
        <div class="chat-note" data-testid="chat-stopped">
          {t("ai.chat.stopped", "Stopped.")}
        </div>
      )}
      {m.steps && m.steps.length > 0 && (
        <details class="ai-details" data-testid="chat-steps">
          <summary>{stepsSummary(m.steps)}</summary>
          <ul class="chat-steps">
            {m.steps.map((s, i) => (
              <li key={i}>
                {s.name} · {s.status}
              </li>
            ))}
          </ul>
        </details>
      )}
      {notices.map((n, i) => (
        <div class="ai-notice" key={i} data-testid={`chat-notice-${n.kind}`}>
          {n.kind === "history-cut" && (
            <span>
              {t(
                "ai.chat.historyCut",
                "The oldest {n} messages did not fit the model and were left out.",
                { n: n.droppedMessages },
              )}
            </span>
          )}
          {n.kind === "interrupted" && (
            <span>
              {t("ai.chat.interrupted", "This answer was interrupted when the page closed.")}
            </span>
          )}
          {n.kind === "input-cut" && (
            <span>
              {t(
                "ai.job.inputCut",
                "Only the first part of this note was sent ({sent} of {total} characters).",
                {
                  sent: fmt(n.sent),
                  total: fmt(n.total),
                },
              )}
            </span>
          )}
          {n.kind === "server-cut" && (
            <span>
              {t(
                "ai.chat.serverCut",
                "The server dropped part of the input to fit its context window ({read} of {window} tokens).",
                { read: fmt(n.promptTokens), window: fmt(n.contextLength) },
              )}
            </span>
          )}
          {n.kind === "tools-off" && (
            <span>
              {t(
                "ai.job.toolsOff",
                "This model is set not to look through your other notes, so it answered without them.",
              )}
            </span>
          )}
          {n.kind === "length-cut" && (
            <>
              <span>{t("ai.job.lengthCut", "The answer was cut off at the length limit.")}</span>
              {last && !m.steps && (
                <button
                  type="button"
                  class="btn btn--sm"
                  data-testid="chat-continue"
                  disabled={busy}
                  onClick={() => act.continueAnswer(m.chatId, m.seq)}
                >
                  {t("ai.job.continue", "Continue")}
                </button>
              )}
              <button
                type="button"
                class="btn btn--sm"
                data-testid="chat-raise-limit"
                onClick={() => act.openModelSettings(m.providerId ?? "", m.model ?? null)}
              >
                {t("ai.chat.raiseLimit", "Raise the limit")}
              </button>
            </>
          )}
        </div>
      ))}
      {m.state === "error" && m.error && (
        <div class="ai-error-row">
          <p class="ai-error" role="alert" data-testid="chat-error">
            {m.error.message}
          </p>
          {last && (
            <button
              type="button"
              class="btn btn--sm"
              data-testid="chat-retry"
              disabled={busy}
              onClick={() => act.retry(m.chatId, m.seq)}
            >
              {t("ai.retry", "Retry")}
            </button>
          )}
          {(m.error.kind === "timeout" || m.error.kind === "context-length") && (
            <button
              type="button"
              class="btn btn--sm"
              onClick={() => act.openModelSettings(m.providerId ?? "", m.model ?? null)}
            >
              {t("ai.job.openSettings", "Open AI settings")}
            </button>
          )}
        </div>
      )}
      {!streaming && (
        <div class="chat-actions">
          {m.text !== "" && (
            <>
              <button
                type="button"
                class="btn btn--sm btn--ghost"
                data-testid="chat-copy"
                onClick={copy}
              >
                {t("ai.chat.copy", "Copy")}
              </button>
              <button
                type="button"
                class="btn btn--sm btn--ghost"
                data-testid="chat-insert"
                disabled={!canInsert}
                title={canInsert ? "" : t("ai.chat.openNote", "Open a note to insert into.")}
                onClick={() => void act.insert(m.chatId, m.seq)}
              >
                {t("ai.chat.insert", "Insert into note")}
              </button>
            </>
          )}
        </div>
      )}
      {!streaming && (m.sent !== undefined || m.hasSent === true) && (
        <SentDetails m={m} act={act} />
      )}
    </li>
  );
}
