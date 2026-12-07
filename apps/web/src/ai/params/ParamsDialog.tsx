// AI settings: generation parameters per provider and model (temperature, context length, ...). Providers on the
// left, their models in the middle, the chosen model's parameters on the right; on a narrow window the three panes
// become steps with a Back button. Nothing is stored until Save; Cancel or Esc with unsaved changes asks once.
// The model list and a model's limits come from the provider only while AI is on and the server is admitted (no
// request otherwise); without them the dialog still works with plain placeholders.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  aiParamRange,
  type AiModelDetails,
  type AiModelInfo,
  type AiParamSpec,
  type AiProviderConfig,
  type AiProviderKind,
  type AiSettings,
} from "@postapad/core";
import { t, useLang } from "../../i18n";
import { getPlatform } from "../../platform";
import { getSettings, setSettings, subscribeSettings } from "../../settings/store";
import { currentAiRuntime } from "../app-ai";
import {
  AddProvider,
  AgyCard,
  probeNeedsReload,
  ProviderCard,
  providerReloadNeeded,
  ReloadNotice,
} from "../ProviderCards";
import { listProviderModels, probeErrorText } from "../settings-logic";
import {
  applyDrafts,
  choiceLabel,
  cleanModelId,
  draftChanged,
  draftKey,
  groupedSpecs,
  capacityLine,
  hasOwnValues,
  inheritedParams,
  parseTexts,
  modelInfoLine,
  modelRows,
  offText,
  onText,
  paramHelp,
  paramLabel,
  parseField,
  placeholderFor,
  storedTexts,
  wireName,
  type Draft,
  type FieldTexts,
} from "./logic";
import {
  applyHarnessDrafts,
  harnessDraftChanged,
  HARNESS_INSTRUCTION_LIMIT,
  HARNESS_NUMBER_FIELDS,
  storedHarnessTexts,
  type HarnessDraft,
  type HarnessTexts,
} from "./harness-draft";
import { closeAiParams, useAiParams, type AiParamsTarget } from "./state";
import "./params.css";

type Level = "providers" | "models" | "params";

type ListState =
  | { kind: "loading" }
  | { kind: "ok"; models: AiModelInfo[] }
  | { kind: "error"; text: string }
  | { kind: "reload" }
  | { kind: "off" };

type DetailState =
  { kind: "loading" } | { kind: "ok"; details: AiModelDetails } | { kind: "error" };

const fmt = (n: number): string => n.toLocaleString("en-US");

function useAi(): AiSettings {
  const [ai, setAi] = useState(() => getSettings().ai);
  useEffect(() => subscribeSettings(() => setAi(getSettings().ai)), []);
  return ai;
}

export function AiParamsDialog() {
  useLang();
  const { target, opens } = useAiParams();
  const ref = useRef<HTMLDialogElement>(null);
  const tryClose = useRef<() => void>(closeAiParams);
  const open = target !== null;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      class="dialog ai-params-dialog"
      data-testid="ai-params"
      aria-labelledby="ai-params-title"
      onCancel={(e) => {
        e.preventDefault(); // Esc: ask first when something is unsaved
        tryClose.current();
      }}
      onClose={closeAiParams}
    >
      {target !== null && <Body key={opens} target={target} closeRef={tryClose} />}
    </dialog>
  );
}

function initialProvider(ai: AiSettings, target: AiParamsTarget): AiProviderConfig | undefined {
  return (
    ai.providers.find((p) => p.id === target.provider) ??
    ai.providers.find((p) => p.kind !== "agy-cli") ??
    ai.providers[0]
  );
}

function Body({ target, closeRef }: { target: AiParamsTarget; closeRef: { current: () => void } }) {
  const ai = useAi();
  const desktop = getPlatform().desktop !== null;
  const first = useMemo(() => initialProvider(getSettings().ai, target), [target]);
  const [providerId, setProviderId] = useState(first?.id ?? "");
  const [model, setModel] = useState<string | null>(
    target.model !== undefined ? target.model : (first?.model ?? null),
  );
  const [level, setLevel] = useState<Level>(
    target.provider === null ? "providers" : target.model !== undefined ? "params" : "models",
  );
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());
  const [hDrafts, setHDrafts] = useState<ReadonlyMap<string, HarnessDraft>>(new Map());
  const [typed, setTyped] = useState<Readonly<Record<string, string[]>>>({});
  const [lists, setLists] = useState<Readonly<Record<string, ListState>>>({});
  const [details, setDetails] = useState<Readonly<Record<string, DetailState>>>({});
  const [confirm, setConfirm] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(() => {
    const f = target.focus;
    const p = first;
    return (
      f !== undefined &&
      p !== undefined &&
      groupedSpecs(p.kind, target.model ?? null).advanced.some((s) => s.key === f)
    );
  });
  const [newModel, setNewModel] = useState("");
  const [manageOpen, setManageOpen] = useState(target.manage === true);
  const runtime = useMemo(() => currentAiRuntime(), []);
  const ctl = useRef(new AbortController());
  useEffect(() => () => ctl.current.abort(), []);

  // A provider added here is shown at once; when the shown one is removed, the first remaining one takes over.
  const seen = useRef(new Set(ai.providers.map((p) => p.id)));
  useEffect(() => {
    const added = ai.providers.find((p) => !seen.current.has(p.id));
    seen.current = new Set(ai.providers.map((p) => p.id));
    if (added) {
      setProviderId(added.id);
      setModel(added.model ?? null);
      setLevel("models");
      setManageOpen(true);
    } else if (!ai.providers.some((p) => p.id === providerId)) {
      const next = ai.providers.find((p) => p.kind !== "agy-cli") ?? ai.providers[0];
      setProviderId(next?.id ?? "");
      setModel(next?.model ?? null);
      setLevel("providers");
    }
  }, [ai.providers, providerId]);

  const provider = ai.providers.find((p) => p.id === providerId);
  const kind: AiProviderKind | null = provider?.kind ?? null;

  // The provider's model list, once per provider while the dialog is open.
  useEffect(() => {
    if (!provider || provider.kind === "agy-cli" || Object.hasOwn(lists, provider.id)) return;
    const id = provider.id;
    const set = (s: ListState): void => setLists((l) => ({ ...l, [id]: s }));
    if (probeNeedsReload(provider, desktop)) {
      set({ kind: "reload" });
      return;
    }
    if (!runtime) {
      set({ kind: "off" });
      return;
    }
    set({ kind: "loading" });
    void listProviderModels(runtime, getSettings().ai, id, ctl.current.signal).then((res) => {
      if (ctl.current.signal.aborted) return;
      if (res.ok) set({ kind: "ok", models: res.models });
      else if (res.kind === "reload") set({ kind: "reload" });
      else set({ kind: "error", text: probeErrorText(res.kind) });
    });
  }, [provider, lists, runtime, desktop]);

  // A field asked for by the opener (e.g. "Longest answer" after a cut-off answer): into view and focused, once.
  useEffect(() => {
    const f = target.focus;
    if (f === undefined) return;
    const el = fieldsPane.current?.querySelector<HTMLElement>(`[data-testid="ai-param-${f}"]`);
    el?.scrollIntoView({ block: "center" });
    el?.focus();
  }, [target.focus]);

  // Another provider or model starts at the top of its fields.
  const fieldsPane = useRef<HTMLElement>(null);
  useEffect(() => {
    if (fieldsPane.current) fieldsPane.current.scrollTop = 0;
  }, [providerId, model]);

  // The chosen model's limits and defaults, once per model.
  const detailKey = model === null ? null : draftKey(providerId, model);
  useEffect(() => {
    if (!provider || model === null || detailKey === null || Object.hasOwn(details, detailKey))
      return;
    const list = lists[provider.id];
    if (!runtime || list?.kind !== "ok") return; // no request while the server cannot be reached
    let instance;
    try {
      instance = runtime.registry.get(getSettings().ai, provider.id);
    } catch {
      return;
    }
    if (!instance.describeModel) return;
    const key = detailKey;
    setDetails((d) => ({ ...d, [key]: { kind: "loading" } }));
    instance.describeModel(model, ctl.current.signal).then(
      (res) => {
        if (!ctl.current.signal.aborted)
          setDetails((d) => ({ ...d, [key]: { kind: "ok", details: res } }));
      },
      () => {
        if (!ctl.current.signal.aborted) setDetails((d) => ({ ...d, [key]: { kind: "error" } }));
      },
    );
  }, [provider, model, detailKey, details, lists, runtime]);

  const key = draftKey(providerId, model);
  const texts: FieldTexts = drafts.get(key)?.texts ?? storedTexts(ai, providerId, model);
  const setTexts = (next: FieldTexts): void => {
    setSaveError(false);
    setConfirm(false);
    setDrafts((m) => {
      const out = new Map(m);
      out.set(key, { provider: providerId, model, texts: next });
      return out;
    });
  };
  const setText = (k: keyof FieldTexts, v: string): void => setTexts({ ...texts, [k]: v });

  const hTexts: HarnessTexts = hDrafts.get(key)?.texts ?? storedHarnessTexts(ai, providerId, model);
  const setHTexts = (next: HarnessTexts): void => {
    setSaveError(false);
    setConfirm(false);
    setHDrafts((m) => {
      const out = new Map(m);
      out.set(key, { provider: providerId, model, texts: next });
      return out;
    });
  };
  const dirty = (): boolean =>
    [...drafts.values()].some((d) => draftChanged(getSettings().ai, d)) ||
    [...hDrafts.values()].some((d) => harnessDraftChanged(getSettings().ai, d));
  closeRef.current = (): void => {
    if (dirty() && !confirm) setConfirm(true);
    else closeAiParams();
  };

  const save = (): void => {
    const res = applyDrafts(getSettings().ai, drafts.values());
    if (!res.ok) {
      const bad = res.invalid[0]!;
      setProviderId(bad.provider);
      setModel(bad.model);
      setLevel("params");
      setSaveError(true);
      return;
    }
    setSettings({ ai: applyHarnessDrafts(res.ai, hDrafts.values()) });
    closeAiParams();
  };

  const pickProvider = (id: string): void => {
    setProviderId(id);
    setModel(ai.providers.find((p) => p.id === id)?.model ?? null);
    setLevel("models");
  };
  const pickModel = (m: string | null): void => {
    setModel(m);
    setLevel("params");
  };
  const addModel = (): void => {
    const id = cleanModelId(newModel);
    if (id === null) return;
    setTyped((m) => ({ ...m, [providerId]: [...(m[providerId] ?? []), id] }));
    setNewModel("");
    pickModel(id);
  };

  const list = provider ? lists[provider.id] : undefined;
  const listed = list?.kind === "ok" ? list.models : [];
  const rows = provider ? modelRows(ai, drafts, provider.id, listed, typed[provider.id] ?? []) : [];
  const detail = detailKey === null ? undefined : details[detailKey];
  const modelDetails = detail?.kind === "ok" ? detail.details : null;
  // Values of "All models" (draft or stored) show through as placeholders of a model's empty fields.
  const inherited = model === null || !provider ? {} : inheritedParams(ai, drafts, provider);
  const groups = kind ? groupedSpecs(kind, model) : { common: [], advanced: [] };
  // What one request can carry with the values on screen (saved or not).
  const capacity =
    provider && kind && kind !== "agy-cli" && model !== null
      ? capacityLine(
          provider,
          { ...inherited, ...parseTexts(kind, texts).params },
          modelDetails?.contextLength ?? listed.find((m) => m.id === model)?.contextLength ?? null,
        )
      : "";

  const back = (to: Level, label: string) => (
    <button
      type="button"
      class="btn btn--sm ai-params-back"
      data-testid={`ai-params-back-${to}`}
      onClick={() => setLevel(to)}
    >
      <span aria-hidden="true">‹ </span>
      {label}
    </button>
  );

  const renderField = (spec: AiParamSpec) =>
    kind && (
      <Field
        key={`${key}:${spec.key}`}
        spec={spec}
        kind={kind}
        text={texts[spec.key] ?? ""}
        placeholder={placeholderFor(spec.key, model === null ? {} : inherited, modelDetails)}
        details={modelDetails}
        onChange={(v) => setText(spec.key, v)}
      />
    );

  return (
    <div class="ai-params-body">
      <header class="ai-params-head">
        <h2 id="ai-params-title">{t("ai.params.title", "AI settings")}</h2>
        <p class="dialog-note">
          {t(
            "ai.params.intro",
            "Fine-tune how each model answers. Empty fields use the model's own defaults.",
          )}
        </p>
      </header>

      {ai.providers.length === 0 ? (
        <div class="ai-params-empty" data-testid="ai-params-none">
          <p class="settings-note">
            {t("ai.params.noProviders", "No provider yet. Add one to get started.")}
          </p>
          <AddProvider desktop={desktop} />
        </div>
      ) : (
        <div class="ai-params-panes" data-level={level}>
          <nav class="ai-params-pane ai-params-providers" aria-labelledby="ai-params-providers-h">
            <h3 id="ai-params-providers-h">{t("ai.params.providers", "Providers")}</h3>
            <ul class="ai-params-list">
              {ai.providers.map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    class="ai-params-item"
                    data-testid={`ai-params-provider-${p.id}`}
                    aria-current={p.id === providerId}
                    onClick={() => pickProvider(p.id)}
                  >
                    <span class="ai-params-item-name">{p.name}</span>
                    <span class="ai-params-item-sub">{providerSub(p)}</span>
                  </button>
                </li>
              ))}
            </ul>
            <details class="ai-params-addprovider" data-testid="ai-params-addprovider">
              <summary>{t("ai.params.addProvider", "Add a provider")}</summary>
              <AddProvider desktop={desktop} />
            </details>
          </nav>

          <section class="ai-params-pane ai-params-models" aria-labelledby="ai-params-models-h">
            {back("providers", t("ai.params.providers", "Providers"))}
            <h3 id="ai-params-models-h">
              {t("ai.params.models", "Models")}
              {provider && <span class="ai-params-h-sub"> · {provider.name}</span>}
            </h3>
            {provider && providerReloadNeeded(provider, desktop) && (
              <ReloadNotice testId="ai-params-reload" scrollTo={`ai-provider-${provider.id}`} />
            )}
            {provider && (
              <details
                class="ai-params-manage"
                data-testid="ai-params-manage"
                open={manageOpen}
                onToggle={(e) => setManageOpen(e.currentTarget.open)}
              >
                <summary>{t("ai.params.manage", "Provider: address, key, connection")}</summary>
                {provider.kind === "agy-cli" ? (
                  <AgyCard key={provider.id} p={provider} />
                ) : (
                  <ProviderCard key={provider.id} p={provider} desktop={desktop} inDialog />
                )}
              </details>
            )}
            {provider?.kind === "agy-cli" ? (
              <p class="settings-note">
                {t("ai.params.noParams", "This provider has no model settings.")}
              </p>
            ) : (
              provider && (
                <>
                  <ListNote list={list} />
                  <ul class="ai-params-list" data-testid="ai-params-models">
                    <li>
                      <ModelButton
                        id={null}
                        label={t(
                          "ai.params.allModels",
                          "All models on this provider (used when a model has no own value)",
                        )}
                        current={model === null}
                        own={hasOwnValues(ai, drafts, provider.id, null)}
                        onPick={pickModel}
                      />
                    </li>
                    {rows.map((r) => (
                      <li key={r.id}>
                        <ModelButton
                          id={r.id}
                          label={r.name ?? r.id}
                          sub={r.name !== null ? r.id : null}
                          current={model === r.id}
                          own={r.own}
                          onPick={pickModel}
                        />
                      </li>
                    ))}
                  </ul>
                  <form
                    class="ai-params-add"
                    onSubmit={(e) => {
                      e.preventDefault();
                      addModel();
                    }}
                  >
                    <TextInput
                      testId="ai-params-new-model"
                      label={t("ai.params.addModel.label", "Another model")}
                      value={newModel}
                      placeholder={t("ai.params.addModel", "Type a model id")}
                      onChange={setNewModel}
                    />
                    <button
                      type="submit"
                      class="btn btn--sm"
                      data-testid="ai-params-add"
                      disabled={cleanModelId(newModel) === null}
                    >
                      {t("ai.params.add", "Add")}
                    </button>
                  </form>
                </>
              )
            )}
          </section>

          <section
            ref={fieldsPane}
            class="ai-params-pane ai-params-fields"
            aria-labelledby="ai-params-fields-h"
          >
            {back("models", t("ai.params.models", "Models"))}
            {provider && kind && kind !== "agy-cli" && (
              <>
                <h3 id="ai-params-fields-h" data-testid="ai-params-current">
                  {model ?? t("ai.params.allModelsShort", "All models")}
                </h3>
                <p class="settings-note" data-testid="ai-params-info">
                  {model === null
                    ? t(
                        "ai.params.allModelsNote",
                        "These values apply to every model on {name} that has no value of its own.",
                        { name: provider.name },
                      )
                    : modelInfoLine(
                        modelDetails,
                        listed.find((m) => m.id === model),
                      ) ||
                      (detail?.kind === "error" || list?.kind === "error"
                        ? t(
                            "ai.params.unreachable",
                            "The server couldn't be reached, so the model's own defaults aren't shown.",
                          )
                        : "")}
                </p>
                {capacity !== "" && (
                  <p class="settings-note" data-testid="ai-params-capacity">
                    {capacity}
                  </p>
                )}
                <h4 class="ai-params-group">{t("ai.params.common", "Common")}</h4>
                {groups.common.map(renderField)}
                {groups.advanced.length > 0 && (
                  <details
                    class="ai-params-advanced"
                    open={advancedOpen}
                    onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
                  >
                    <summary data-testid="ai-params-advanced">
                      {t("ai.params.advanced", "Advanced ({n})", { n: groups.advanced.length })}
                    </summary>
                    {groups.advanced.map(renderField)}
                  </details>
                )}
                <div class="ai-params-reset-row">
                  <button
                    type="button"
                    class="btn btn--sm"
                    data-testid="ai-params-reset-model"
                    disabled={!hasOwnValues(ai, drafts, provider.id, model)}
                    onClick={() => setTexts({})}
                  >
                    {model === null
                      ? t("ai.params.resetAll", "Clear the all-models values")
                      : t("ai.params.resetModel", "Reset this model")}
                  </button>
                </div>
                <InstructionsSection
                  texts={hTexts}
                  onChange={setHTexts}
                  all={model === null}
                  providerName={provider.name}
                />
              </>
            )}
          </section>
        </div>
      )}

      <footer class="dialog-actions ai-params-actions">
        {confirm ? (
          <>
            <p class="ai-params-confirm" role="alert" data-testid="ai-params-confirm">
              {t("ai.params.confirm", "You have unsaved changes. Discard them?")}
            </p>
            <button
              type="button"
              class="btn"
              data-testid="ai-params-keep"
              onClick={() => setConfirm(false)}
            >
              {t("ai.params.keep", "Keep editing")}
            </button>
            <button
              type="button"
              class="btn"
              data-testid="ai-params-discard"
              onClick={closeAiParams}
            >
              {t("ai.params.discard", "Discard")}
            </button>
          </>
        ) : (
          <>
            {saveError && (
              <p class="ai-params-confirm ai-error" role="alert" data-testid="ai-params-save-error">
                {t("ai.params.fix", "Fix the marked fields first.")}
              </p>
            )}
            <button
              type="button"
              class="btn"
              data-testid="ai-params-cancel"
              onClick={() => closeRef.current()}
            >
              {t("ai.params.cancel", "Cancel")}
            </button>
            <button
              type="button"
              class="btn btn--primary"
              data-testid="ai-params-save"
              disabled={ai.providers.length === 0}
              onClick={save}
            >
              {t("ai.params.save", "Save")}
            </button>
          </>
        )}
      </footer>
    </div>
  );
}

/** How the model is prompted: the built-in prompt style, its own instructions, tools, and a few budgets. */
function InstructionsSection({
  texts,
  onChange,
  all,
  providerName,
}: {
  texts: HarnessTexts;
  onChange: (next: HarnessTexts) => void;
  all: boolean;
  providerName: string;
}) {
  const set = (k: keyof HarnessTexts, v: string): void => onChange({ ...texts, [k]: v });
  const labels: Record<(typeof HARNESS_NUMBER_FIELDS)[number], string> = {
    maxTurns: t("ai.harness.maxTurns", "Most rounds of reading notes"),
    maxToolCalls: t("ai.harness.maxToolCalls", "Most note lookups in one answer"),
    maxReadChars: t("ai.harness.maxReadChars", "Most characters of notes to read"),
  };
  const dflt = t("ai.harness.default", "Default");
  return (
    <section class="ai-params-instructions" data-testid="ai-harness">
      <h4 class="ai-params-group">{t("ai.harness.title", "Instructions")}</h4>
      <p class="settings-note">
        {all
          ? t(
              "ai.harness.noteAll",
              "How every model on {name} is prompted, unless it has its own settings.",
              { name: providerName },
            )
          : t(
              "ai.harness.note",
              "Tune how this model is prompted. Short models do better with the short style and a few clear rules of your own.",
            )}
      </p>
      <label class="ai-param">
        <span class="ai-param-label">{t("ai.harness.style", "Built-in prompt style")}</span>
        <select
          data-testid="ai-harness-style"
          value={texts.style ?? ""}
          onChange={(e) => set("style", e.currentTarget.value)}
        >
          <option value="">{dflt}</option>
          <option value="auto">{t("ai.harness.style.auto", "Automatic")}</option>
          <option value="full">{t("ai.harness.style.full", "Full")}</option>
          <option value="compact">{t("ai.harness.style.compact", "Short")}</option>
        </select>
      </label>
      <label class="ai-param">
        <span class="ai-param-label">
          {t("ai.harness.instructions", "Your instructions for this model")}
        </span>
        <textarea
          class="ai-harness-text"
          rows={5}
          maxLength={HARNESS_INSTRUCTION_LIMIT}
          data-testid="ai-harness-instructions"
          placeholder={t(
            "ai.harness.instructions.placeholder",
            "Added at the end of every request to this model.",
          )}
          value={texts.instructions ?? ""}
          onInput={(e) => set("instructions", e.currentTarget.value)}
        />
      </label>
      <label class="ai-param">
        <span class="ai-param-label">{t("ai.harness.tools", "Look through other notes")}</span>
        <select
          data-testid="ai-harness-tools"
          value={texts.tools ?? ""}
          onChange={(e) => set("tools", e.currentTarget.value)}
        >
          <option value="">{dflt}</option>
          <option value="auto">{t("ai.harness.tools.auto", "Allowed")}</option>
          <option value="off">{t("ai.harness.tools.off", "Never")}</option>
        </select>
      </label>
      {HARNESS_NUMBER_FIELDS.map((k) => (
        <label class="ai-param" key={k}>
          <span class="ai-param-label">{labels[k]}</span>
          <input
            type="text"
            inputMode="numeric"
            data-testid={`ai-harness-${k}`}
            placeholder={dflt}
            value={texts[k] ?? ""}
            onInput={(e) => set(k, e.currentTarget.value)}
          />
        </label>
      ))}
      <div class="ai-params-reset-row">
        <button
          type="button"
          class="btn btn--sm"
          data-testid="ai-harness-reset"
          disabled={Object.keys(texts).length === 0}
          onClick={() => onChange({})}
        >
          {t("ai.harness.reset", "Reset instructions")}
        </button>
      </div>
    </section>
  );
}

function providerSub(p: AiProviderConfig): string {
  if (p.kind === "agy-cli") return "Antigravity CLI";
  try {
    return new URL(p.baseUrl).host;
  } catch {
    return p.baseUrl;
  }
}

function ListNote({ list }: { list: ListState | undefined }) {
  if (!list || list.kind === "ok" || list.kind === "reload") return null;
  const text =
    list.kind === "loading"
      ? t("ai.params.loading", "Loading the model list...")
      : list.kind === "off"
        ? t(
            "ai.params.listOff",
            "Turn on AI in Settings to load the model list. You can still type a model id below.",
          )
        : `${list.text} ${t("ai.params.typeInstead", "You can still type a model id below.")}`;
  return (
    <p class="settings-note" role="status" data-testid="ai-params-list-note" data-kind={list.kind}>
      {text}
    </p>
  );
}

function ModelButton({
  id,
  label,
  sub = null,
  current,
  own,
  onPick,
}: {
  id: string | null;
  label: string;
  sub?: string | null;
  current: boolean;
  own: boolean;
  onPick: (id: string | null) => void;
}) {
  return (
    <button
      type="button"
      class="ai-params-item"
      data-testid={id === null ? "ai-params-model-all" : `ai-params-model-${id}`}
      aria-current={current}
      onClick={() => onPick(id)}
    >
      <span class="ai-params-item-name">{label}</span>
      {sub !== null && <span class="ai-params-item-sub">{sub}</span>}
      {own && (
        <span
          class="ai-params-own"
          data-testid="ai-params-own"
          title={t("ai.params.own", "Has its own values")}
        >
          <span aria-hidden="true">●</span>
          <span class="sr-only">{t("ai.params.own", "Has its own values")}</span>
        </span>
      )}
    </button>
  );
}

/**
 * Hands a field's value over only outside an IME composition: a half-typed syllable is never taken, the committed
 * text is taken on compositionend. Preact binds `onCompositionEnd` under a mixed-case event name the browser never
 * fires, so the real (lower-case) events are listened to on the element.
 */
function useImeSafe<E extends HTMLInputElement | HTMLTextAreaElement>(
  onChange: (v: string) => void,
): {
  ref: { current: E | null };
  onInput: (e: { currentTarget: E; isComposing?: boolean }) => void;
} {
  const ref = useRef<E>(null);
  const composing = useRef(false);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const start = (): void => {
      composing.current = true;
    };
    const end = (): void => {
      composing.current = false;
      latest.current(el.value);
    };
    el.addEventListener("compositionstart", start);
    el.addEventListener("compositionend", end);
    return () => {
      el.removeEventListener("compositionstart", start);
      el.removeEventListener("compositionend", end);
    };
  }, []);
  return {
    ref,
    onInput: (e) => {
      if (composing.current || e.isComposing === true) return;
      latest.current(e.currentTarget.value);
    },
  };
}

/** A text field that hands over its value only outside an IME composition (a half-typed syllable is never used). */
function TextInput({
  testId,
  id,
  label,
  value,
  placeholder,
  invalid = false,
  describedBy,
  inputMode,
  onChange,
}: {
  testId: string;
  id?: string;
  label?: string;
  value: string;
  placeholder: string;
  invalid?: boolean;
  describedBy?: string;
  inputMode?: "decimal" | "numeric" | "text";
  onChange: (v: string) => void;
}) {
  const ime = useImeSafe<HTMLInputElement>(onChange);
  return (
    <input
      ref={ime.ref}
      type="text"
      id={id}
      data-testid={testId}
      aria-label={id === undefined ? label : undefined}
      aria-invalid={invalid}
      aria-describedby={describedBy}
      autocomplete="off"
      spellcheck={false}
      inputMode={inputMode}
      value={value}
      placeholder={placeholder}
      onInput={ime.onInput}
    />
  );
}

/** "Default", or "Default (high)" when the default is known. */
function defaultOption(placeholder: string): string {
  const plain = t("ai.params.default", "Default");
  return placeholder === plain
    ? plain
    : t("ai.params.defaultIs", "Default ({v})", { v: placeholder });
}

function rangeText(
  spec: AiParamSpec,
  kind: AiProviderKind,
  details: AiModelDetails | null,
): string {
  if (spec.type !== "float" && spec.type !== "int") return "";
  const { min, max } = aiParamRange(spec, kind);
  if (spec.key === "contextLength" && details?.contextLength)
    return t("ai.params.upTo", "up to {n}", { n: fmt(details.contextLength) });
  if (spec.key === "maxOutputTokens" && details?.maxOutputTokens)
    return t("ai.params.upTo", "up to {n}", { n: fmt(details.maxOutputTokens) });
  if (min === undefined || max === undefined) return "";
  return `${spec.type === "int" ? fmt(min) : String(min)}–${spec.type === "int" ? fmt(max) : String(max)}`;
}

function Field({
  spec,
  kind,
  text,
  placeholder,
  details,
  onChange,
}: {
  spec: AiParamSpec;
  kind: AiProviderKind;
  text: string;
  placeholder: string;
  details: AiModelDetails | null;
  onChange: (v: string) => void;
}) {
  const id = `ai-param-${spec.key}`;
  const parsed = parseField(spec, kind, text);
  const error = parsed.ok ? null : parsed.error;
  const label = paramLabel(spec.key);
  const wire = wireName(spec.key, kind);
  const range = rangeText(spec, kind, details);
  const describedBy = `${id}-help${error !== null ? ` ${id}-error` : ""}`;

  let input;
  if (spec.type === "bool" || spec.type === "think" || spec.type === "effort") {
    const values =
      spec.type === "bool"
        ? ["true", "false"]
        : spec.type === "think"
          ? (details?.thinkValues ?? ["on", "off"])
          : [...(spec.kinds[kind]?.choices ?? [])];
    if (text !== "" && !values.includes(text)) values.push(text);
    input = (
      <select
        id={id}
        data-testid={id}
        aria-describedby={describedBy}
        value={text}
        onChange={(e) => onChange(e.currentTarget.value)}
      >
        <option value="">{defaultOption(placeholder)}</option>
        {values.map((v) => (
          <option key={v} value={v}>
            {spec.type === "bool" ? (v === "true" ? onText() : offText()) : choiceLabel(v)}
          </option>
        ))}
      </select>
    );
  } else if (spec.type === "stop") {
    input = (
      <StopInput
        id={id}
        text={text}
        placeholder={placeholder}
        describedBy={describedBy}
        invalid={error !== null}
        onChange={onChange}
      />
    );
  } else {
    input = (
      <TextInput
        testId={id}
        id={id}
        value={text}
        placeholder={placeholder}
        invalid={error !== null}
        describedBy={describedBy}
        inputMode={spec.type === "int" ? "numeric" : spec.type === "float" ? "decimal" : "text"}
        onChange={onChange}
      />
    );
  }

  return (
    <div class="ai-param" data-testid={`ai-param-row-${spec.key}`}>
      <div class="ai-param-head">
        <label for={id}>{label}</label>
        {wire !== "" && <code class="ai-param-wire">{wire}</code>}
        {range !== "" && <span class="ai-param-range">{range}</span>}
      </div>
      <div class="ai-param-input">
        {input}
        <button
          type="button"
          class="btn btn--sm ai-param-reset"
          data-testid={`${id}-reset`}
          aria-label={t("ai.params.resetField", "Reset {name} to default", { name: label })}
          title={t("ai.params.resetField", "Reset {name} to default", { name: label })}
          disabled={text.trim() === ""}
          onClick={() => onChange("")}
        >
          <span aria-hidden="true">↺</span>
        </button>
      </div>
      <p id={`${id}-help`} class="ai-param-help">
        {paramHelp(spec.key, kind)}
      </p>
      {error !== null && (
        <p
          id={`${id}-error`}
          class="ai-param-error ai-error"
          role="alert"
          data-testid={`${id}-error`}
        >
          {error}
        </p>
      )}
    </div>
  );
}

function StopInput({
  id,
  text,
  placeholder,
  describedBy,
  invalid,
  onChange,
}: {
  id: string;
  text: string;
  placeholder: string;
  describedBy: string;
  invalid: boolean;
  onChange: (v: string) => void;
}) {
  const ime = useImeSafe<HTMLTextAreaElement>(onChange);
  return (
    <textarea
      ref={ime.ref}
      id={id}
      data-testid={id}
      rows={2}
      spellcheck={false}
      aria-invalid={invalid}
      aria-describedby={describedBy}
      value={text}
      placeholder={placeholder}
      onInput={ime.onInput}
    />
  );
}
