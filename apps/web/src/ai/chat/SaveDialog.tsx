// "Save as note": the whole transcript (fixed English labels) or an AI summary. A native modal <dialog>. The summary runs
// here, is editable once it is done, and nothing is written until Save. Keys never appear in either text.
import { useEffect, useRef, useState } from "preact/hooks";
import { chatTranscript, parseSummary } from "@postapad/core";
import { t } from "../../i18n";
import { isComposingKey } from "../../ime-key";
import type { ChatActions, ChatOpenView, ChatSummaryView } from "./types";

type Mode = "transcript" | "summary";

export function SaveDialog({
  open,
  summary,
  act,
  onClose,
}: {
  open: ChatOpenView;
  summary: ChatSummaryView | null;
  act: ChatActions;
  onClose: () => void;
}) {
  const dlg = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<Mode>("transcript");
  const [title, setTitle] = useState(open.chat.title);
  const [edited, setEdited] = useState<string | null>(null);
  // The finished summary text that `edited` was last filled from: the field stays disabled until then, so a keystroke
  // can never land before the fill and be overwritten by it.
  const [filled, setFilled] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const chatId = open.chat.id;
  const mine = summary?.chatId === chatId ? summary : null;
  const transcript = chatTranscript(open.messages);

  useEffect(() => {
    const el = dlg.current;
    if (el && !el.open) el.showModal();
  }, []);
  const close = (): void => {
    act.summaryClose();
    onClose();
  };
  // When the summary finishes, its title and text fill the fields (the user may edit them).
  const doneText = mine?.state === "done" ? mine.text : null;
  useEffect(() => {
    if (doneText === null) return;
    const p = parseSummary(doneText);
    if (p.title !== "") setTitle(p.title);
    setEdited(p.body);
    setFilled(doneText);
  }, [doneText]);

  const body = mode === "transcript" ? transcript : (edited ?? "");
  const running = mine?.state === "running";
  const canSave = title.trim() !== "" && body.trim() !== "" && !running;
  const save = async (): Promise<void> => {
    if (!canSave) return;
    const id = await act.save(chatId, title.trim(), body);
    if (id === null) setFailed(true);
    else close();
  };

  return (
    <dialog
      ref={dlg}
      class="dialog chat-save"
      data-testid="chat-save-dialog"
      aria-labelledby="chat-save-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <div class="dialog-body">
        <h2 id="chat-save-title">{t("ai.chat.save.title", "Save as note")}</h2>
        <fieldset class="chat-save-modes">
          <label>
            <input
              type="radio"
              name="chat-save-mode"
              data-testid="chat-save-transcript"
              checked={mode === "transcript"}
              onChange={() => setMode("transcript")}
            />{" "}
            {t("ai.chat.save.transcript", "Full transcript")}
          </label>
          <label>
            <input
              type="radio"
              name="chat-save-mode"
              data-testid="chat-save-summary"
              checked={mode === "summary"}
              onChange={() => setMode("summary")}
            />{" "}
            {t("ai.chat.save.summary", "AI summary")}
          </label>
        </fieldset>
        <label class="ai-field">
          <span>{t("ai.chat.save.noteTitle", "Title")}</span>
          <input
            type="text"
            data-testid="chat-save-note-title"
            value={title}
            onInput={(e) => setTitle(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isComposingKey(e)) e.preventDefault();
            }}
          />
        </label>
        {mode === "transcript" ? (
          <pre class="chat-save-preview" data-testid="chat-save-preview">
            {transcript}
          </pre>
        ) : (
          <div class="chat-save-summary">
            {mine === null || mine.state === "stopped" || mine.state === "error" ? (
              <button
                type="button"
                class="btn btn--sm"
                data-testid="chat-summary-run"
                onClick={() => act.summaryStart(chatId)}
              >
                {t("ai.chat.save.write", "Write summary")}
              </button>
            ) : running ? (
              <button
                type="button"
                class="btn btn--sm"
                data-testid="chat-summary-stop"
                onClick={() => act.summaryStop()}
              >
                {t("ai.chat.stop", "Stop")}
              </button>
            ) : null}
            {mine?.cut && (
              <p class="chat-note" data-testid="chat-summary-cut">
                {mine.cut.partial
                  ? t(
                      "ai.chat.save.cutPart",
                      "Only part of the newest message was summarized, because it is very long.",
                    )
                  : t("ai.chat.save.cut", "Only the last {n} messages were summarized.", {
                      n: mine.cut.kept,
                    })}
              </p>
            )}
            {mine?.error && (
              <p class="ai-error" role="alert">
                {mine.error}
              </p>
            )}
            {mine?.thinking !== undefined && mine.thinking !== "" && (
              <details class="ai-details">
                <summary>{t("ai.chat.thinking", "Thinking")}</summary>
                <div class="chat-text chat-text--muted">{mine.thinking}</div>
              </details>
            )}
            {running ? (
              <pre class="chat-save-preview" data-testid="chat-summary-live">
                {mine.text}
              </pre>
            ) : (
              <textarea
                class="chat-save-edit"
                data-testid="chat-summary-text"
                rows={10}
                value={edited ?? ""}
                disabled={doneText === null || filled !== doneText}
                aria-label={t("ai.chat.save.summaryText", "Summary")}
                onInput={(e) => setEdited(e.currentTarget.value)}
              />
            )}
            {mine?.sent && (
              <details class="ai-details">
                <summary>{t("ai.sent", "What was sent")}</summary>
                <pre class="ai-sent">{mine.sent}</pre>
              </details>
            )}
          </div>
        )}
        {failed && (
          <p class="ai-error" role="alert">
            {t("ai.chat.save.failed", "The note could not be saved.")}
          </p>
        )}
        <div class="dialog-actions">
          <button type="button" class="btn" data-testid="chat-save-cancel" onClick={close}>
            {t("dialog.cancel", "Cancel")}
          </button>
          <button
            type="button"
            class="btn btn--primary"
            data-testid="chat-save-go"
            disabled={!canSave}
            onClick={() => void save()}
          >
            {t("ai.chat.save.save", "Save")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
