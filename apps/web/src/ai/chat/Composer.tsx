// The message box: Enter sends, Shift+Enter is a new line, Ctrl/Cmd+Enter sends. A key that belongs to an IME
// composition never sends. The draft is kept per chat in this window's memory. Nothing from the open note is added
// unless the user clicks "Add current note".
import { useEffect, useRef, useState } from "preact/hooks";
import { t } from "../../i18n";
import { isComposingKey } from "../../ime-key";
import { composerKey } from "./keys";
import type { ChatActions, ChatOpenView, SendResult } from "./types";

const drafts = new Map<string, string>();

export function sendProblem(r: Exclude<SendResult, { ok: true }>): string {
  switch (r.reason) {
    case "busy":
      return t("ai.chat.busy", "This chat is answering in another tab.");
    case "sending":
      return t("ai.chat.sendingPrev", "The previous message is still being sent.");
    case "no-target":
      return t("ai.chat.noTarget", "Choose a provider and model first.");
    case "input-too-long":
      return t("ai.chat.inputTooLong", "This message is too long to send.");
    case "attach-too-long":
      return t("ai.chat.attachTooLong", "The attached note is too long to send.");
    case "too-long":
      return t(
        "ai.chat.tooLong",
        "This message is too long for the model (about {n} tokens, room {room}).",
        { n: r.tokens ?? 0, room: r.room ?? 0 },
      );
    case "unavailable":
      return t("ai.chat.unavailable", "AI is not available right now.");
    default:
      return t("ai.chat.sendFailed", "The message could not be sent.");
  }
}

export function Composer({
  open,
  act,
  hasTarget,
  disabled,
  webOn,
  webMode,
}: {
  open: ChatOpenView;
  act: ChatActions;
  hasTarget: boolean;
  disabled: boolean;
  /** Web search is on in the settings. */
  webOn: boolean;
  webMode: "native" | "endpoint" | null;
}) {
  const id = open.chat.id;
  const [text, setText] = useState(drafts.get(id) ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const [sendingNow, setSendingNow] = useState(false);
  // Chosen for one message: off again after every send (and for every chat).
  const [web, setWeb] = useState(false);
  const inFlight = useRef(false); // a second Enter before the next render must not send again
  const box = useRef<HTMLTextAreaElement>(null);
  const lastId = useRef(id);
  useEffect(() => {
    if (lastId.current === id) return;
    lastId.current = id;
    setText(drafts.get(id) ?? "");
    setProblem(null);
    setWeb(false);
  }, [id]);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 8 * 22)}px`;
  }, [text]);

  const set = (v: string): void => {
    drafts.set(id, v);
    setText(v);
  };
  const canSend = hasTarget && !open.answering && !sendingNow && text.trim() !== "" && !disabled;
  const submit = async (): Promise<void> => {
    if (!canSend || inFlight.current) return;
    const sending = text;
    inFlight.current = true;
    setSendingNow(true);
    let r: SendResult;
    try {
      r = await act.send(id, sending, web && webMode !== null);
    } catch {
      r = { ok: false, reason: "failed" };
    } finally {
      inFlight.current = false;
      setSendingNow(false);
    }
    if (r.ok) {
      // Cleared only when it was stored; what was typed meanwhile stays.
      if (drafts.get(id) === sending) set("");
      setWeb(false);
      setProblem(null);
    } else setProblem(sendProblem(r));
  };

  return (
    <div class="chat-composer" data-testid="chat-composer">
      {open.attachments.length > 0 && (
        <div class="chat-chips">
          {open.attachments.map((a) => (
            <span class="chat-chip chat-chip--att" key={a.noteId} data-testid="chat-att">
              {a.title || t("sidebar.untitled", "Untitled")}
              <button
                type="button"
                class="chat-chip-x"
                aria-label={t("ai.chat.unattach", "Remove from the message")}
                onClick={() => act.unattach(id, a.noteId)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {problem !== null && (
        <p class="ai-error" role="alert" data-testid="chat-problem">
          {problem}
        </p>
      )}
      <textarea
        ref={box}
        class="chat-input"
        data-testid="chat-input"
        rows={2}
        value={text}
        disabled={disabled}
        placeholder={t("ai.chat.placeholder", "Write a message")}
        aria-label={t("ai.chat.placeholder", "Write a message")}
        onInput={(e) => set(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && open.answering && !isComposingKey(e)) {
            e.preventDefault();
            act.stop(id);
            return;
          }
          if (composerKey(e) === "send") {
            e.preventDefault();
            void submit();
          }
        }}
      />
      {webOn && (
        <div class="chat-web">
          <label class="chat-explore">
            <input
              type="checkbox"
              data-testid="chat-web"
              checked={web && webMode !== null}
              disabled={webMode === null || disabled}
              onChange={(e) => setWeb(e.currentTarget.checked)}
            />
            {t("ai.chat.web", "Use the web for this message")}
          </label>
          {webMode === null && (
            <span class="ai-hint" data-testid="chat-web-no">
              {t(
                "ai.chat.webNo",
                "Not available for this provider: set a search server in the AI settings.",
              )}
            </span>
          )}
          {webMode !== null && web && (
            <p class="ai-disclosure" data-testid="chat-web-note">
              {webMode === "native"
                ? t(
                    "ai.chat.webNative",
                    "The provider searches the web on its own side; you will see the searches after the answer.",
                  )
                : t(
                    "ai.chat.webEndpoint",
                    "Search words are sent to your search server, one search at a time.",
                  )}
            </p>
          )}
        </div>
      )}
      <div class="chat-composer-row">
        <button
          type="button"
          class="btn btn--sm btn--ghost"
          data-testid="chat-add-note"
          disabled={disabled}
          onClick={() => act.attach(id)}
        >
          {t("ai.chat.addNote", "Add current note")}
        </button>
        <span class="ai-spacer" />
        {open.answering ? (
          <button
            type="button"
            class="btn btn--sm"
            data-testid="chat-stop"
            onClick={() => act.stop(id)}
          >
            {t("ai.chat.stop", "Stop")}
          </button>
        ) : (
          <button
            type="button"
            class="btn btn--sm btn--primary"
            data-testid="chat-send"
            disabled={!canSend}
            aria-busy={sendingNow}
            onClick={() => void submit()}
          >
            {sendingNow ? t("ai.chat.sending", "Sending…") : t("ai.chat.send", "Send")}
          </button>
        )}
      </div>
    </div>
  );
}
