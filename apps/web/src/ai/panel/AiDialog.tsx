// The AI dialog: the "Ask AI" prompt form (prompt, optional open-note context, provider and model) and the small
// picker `startAiJob` opens when the target is "Ask each time". A native modal <dialog> (focus trap, Esc). It renders
// nothing while AI is unavailable (AI stays invisible until configured). Ctrl/Cmd+Enter submits; never while an IME composition is active.
import { isAgyEnabled } from "../agy-state";
import { useEffect, useRef, useState } from "preact/hooks";
import { providerUsable, type AiProviderConfig } from "@postapad/core";
import { t, useLang } from "../../i18n";
import { getActiveEditor } from "../../editor/commands";
import { getNotesState } from "../../notes/store";
import { getPlatform } from "../../platform";
import { useCommandState } from "../../commands/platform";
import { aiSettings, useAiAvailable } from "../gate";
import {
  closeAiDialog,
  getAiDialog,
  subscribeAiPanel,
  type AiDialog as DialogState,
} from "./state";
import { FREE_PROMPT_SKILL, startAiJob, type Target } from "./start";
import { usableWebMode } from "../web-mode";

function useDialog(): DialogState | null {
  const [, set] = useState(0);
  useEffect(() => {
    const fn = (): void => set((n) => n + 1);
    const off = subscribeAiPanel(fn);
    fn();
    return off;
  }, []);
  return getAiDialog();
}

const usableProviders = (): AiProviderConfig[] =>
  aiSettings().providers.filter((p) => providerUsable(p, getPlatform().kind, isAgyEnabled()));

function WebAskForm({ dialog }: { dialog: Extract<DialogState, { kind: "web-ask" }> }) {
  const [query, setQuery] = useState(dialog.query);
  const composing = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.focus(), []);
  const allow = (): void => {
    if (query.trim() === "") return;
    dialog.resolve(query.trim());
    closeAiDialog();
  };
  return (
    <form
      class="dialog-body ai-form"
      data-testid="ai-web-ask"
      onSubmit={(e) => {
        e.preventDefault();
        if (!composing.current) allow();
      }}
    >
      <h2 id="ai-dialog-title">{t("ai.web.ask.title", "Search the web for this?")}</h2>
      <p class="ai-disclosure">
        {t(
          "ai.web.ask.body",
          "The AI wants to send this search to your search server. You can change the words first.",
        )}
      </p>
      <label class="ai-field">
        <span>{t("ai.web.ask.query", "Search words")}</span>
        <input
          ref={field}
          type="text"
          data-testid="ai-web-query"
          value={query}
          autocomplete="off"
          spellcheck={false}
          onInput={(e) => setQuery(e.currentTarget.value)}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => (composing.current = false)}
        />
      </label>
      <div class="dialog-actions">
        <button
          type="button"
          class="btn"
          data-testid="ai-web-stop"
          onClick={() => {
            dialog.resolve(null);
            closeAiDialog();
          }}
        >
          {t("ai.web.ask.stop", "Stop searching")}
        </button>
        <button
          type="submit"
          class="btn btn--primary"
          data-testid="ai-web-allow"
          disabled={query.trim() === ""}
        >
          {t("ai.web.ask.allow", "Search")}
        </button>
      </div>
    </form>
  );
}

function Form({ dialog }: { dialog: Exclude<DialogState, { kind: "web-ask" }> }) {
  const providers = usableProviders();
  const ai = aiSettings();
  const initial =
    (dialog.kind === "pick" ? dialog.opts.providerId : undefined) ??
    (ai.defaultProvider && providers.some((p) => p.id === ai.defaultProvider)
      ? ai.defaultProvider
      : providers[0]?.id) ??
    "";
  const [providerId, setProviderId] = useState(initial);
  const [model, setModel] = useState(
    (dialog.kind === "pick" ? dialog.opts.model : undefined) ??
      providers.find((p) => p.id === initial)?.model ??
      "",
  );
  const [prompt, setPrompt] = useState("");
  const noteId = getNotesState().selectedId;
  const [withNote, setWithNote] = useState(noteId !== null);
  // Web search is chosen again for every run (off each time the dialog opens).
  const [useWeb, setUseWeb] = useState(false);
  const kind = providers.find((p) => p.id === providerId)?.kind;
  const webMode = dialog.kind === "prompt" && kind ? usableWebMode(ai, kind) : null;
  const composing = useRef(false);
  const first = useRef<HTMLTextAreaElement | HTMLSelectElement>(null);
  useEffect(() => first.current?.focus(), []);

  const ready =
    providerId !== "" && model.trim() !== "" && (dialog.kind === "pick" || prompt.trim() !== "");
  const submit = (): void => {
    if (!ready) return;
    const target: Target = { providerId, model: model.trim() };
    if (dialog.kind === "pick") {
      dialog.resolve(target);
      closeAiDialog();
      return;
    }
    const text = withNote && noteId !== null ? (getActiveEditor()?.getValue() ?? "") : "";
    closeAiDialog();
    void startAiJob({
      skillId: FREE_PROMPT_SKILL,
      prompt: prompt.trim(),
      context: { noteId: withNote ? noteId : null, text },
      providerId: target.providerId,
      model: target.model,
      ...(useWeb && webMode !== null ? { web: true } : {}),
    });
  };

  return (
    <form
      class="dialog-body ai-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <h2 id="ai-dialog-title">
        {dialog.kind === "pick"
          ? t("ai.pick.title", "Choose a provider")
          : t("ai.ask.title", "Ask AI")}
      </h2>
      {dialog.kind === "prompt" && (
        <>
          <label class="ai-field">
            <span>{t("ai.ask.prompt", "What should the AI do?")}</span>
            <textarea
              ref={first as { current: HTMLTextAreaElement | null }}
              data-testid="ai-prompt"
              rows={4}
              value={prompt}
              onInput={(e) => setPrompt(e.currentTarget.value)}
              onCompositionStart={() => (composing.current = true)}
              onCompositionEnd={() => (composing.current = false)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  (e.ctrlKey || e.metaKey) &&
                  !e.isComposing &&
                  !composing.current
                ) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
          </label>
          <label class="ai-check">
            <input
              type="checkbox"
              data-testid="ai-with-note"
              checked={withNote}
              disabled={noteId === null}
              onChange={(e) => setWithNote(e.currentTarget.checked)}
            />
            <span>{t("ai.ask.withNote", "Send the open note with it")}</span>
          </label>
        </>
      )}
      <label class="ai-field">
        <span>{t("ai.pick.provider", "Provider")}</span>
        <select
          ref={
            dialog.kind === "pick" ? (first as { current: HTMLSelectElement | null }) : undefined
          }
          data-testid="ai-provider"
          value={providerId}
          onChange={(e) => {
            const id = e.currentTarget.value;
            setProviderId(id);
            setModel(providers.find((p) => p.id === id)?.model ?? "");
          }}
        >
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      <label class="ai-field">
        <span>{t("ai.pick.model", "Model")}</span>
        <input
          type="text"
          data-testid="ai-model"
          value={model}
          autocomplete="off"
          spellcheck={false}
          onInput={(e) => setModel(e.currentTarget.value)}
        />
      </label>
      {dialog.kind === "prompt" && ai.web.enabled && (
        <>
          <label class="ai-check">
            <input
              type="checkbox"
              data-testid="ai-ask-web"
              checked={useWeb && webMode !== null}
              disabled={webMode === null}
              onChange={(e) => setUseWeb(e.currentTarget.checked)}
            />
            <span>{t("ai.ask.web", "Use the web for this task")}</span>
          </label>
          {webMode === null ? (
            <p class="ai-hint" data-testid="ai-ask-web-no">
              {t(
                "ai.chat.webNo",
                "Not available for this provider: set a search server in the AI settings.",
              )}
            </p>
          ) : (
            useWeb && (
              <p class="ai-disclosure" data-testid="ai-ask-web-note">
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
            )
          )}
        </>
      )}
      <p class="ai-disclosure">
        {t("ai.disclosure", "Only the content you choose is sent to the provider you set up.")}
      </p>
      <div class="dialog-actions">
        <button type="button" class="btn" onClick={closeAiDialog}>
          {t("ai.dialog.cancel", "Cancel")}
        </button>
        <button type="submit" class="btn btn--primary" data-testid="ai-run" disabled={!ready}>
          {dialog.kind === "pick" ? t("ai.pick.ok", "Use this") : t("ai.ask.run", "Run")}
        </button>
      </div>
    </form>
  );
}

export function AiDialog() {
  useLang();
  useCommandState();
  const available = useAiAvailable();
  const dialog = useDialog();
  const ref = useRef<HTMLDialogElement>(null);
  const open = available && dialog !== null;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  if (!available) return null;
  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="ai-dialog"
      aria-labelledby="ai-dialog-title"
      onClose={closeAiDialog}
    >
      {open &&
        (dialog.kind === "web-ask" ? (
          <WebAskForm dialog={dialog} key="web-ask" />
        ) : (
          <Form dialog={dialog} key={dialog.kind} />
        ))}
    </dialog>
  );
}
