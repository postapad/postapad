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

function Form({ dialog }: { dialog: DialogState }) {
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
      {open && <Form dialog={dialog} key={dialog.kind} />}
    </dialog>
  );
}
