// Settings > AI. While AI is off this is the only AI surface in the app (it is how AI is turned on). The key field is
// write-only: it never shows a stored key, only "Stored" / "Not set".
import { useEffect, useRef, useState } from "preact/hooks";
import { aiConnectOrigins, type AiModelInfo, type AiProviderConfig } from "@postapad/core";
import { t } from "../i18n";
import { getPlatform } from "../platform";
import { getSettings, setSettings } from "../settings/store";
import { needsReloadFor } from "../net/connect-lock";
import { reloadApp } from "../windows/save-all";
import { desktopAiOrigins, desktopNeedsReloadFor } from "./desktop-transport";
import { canConfirmAgy, normalizeAgyStatus, readAgyStatus, type AgyView } from "./agy-state";
import { appKeyStore, currentAiRuntime } from "./app-ai";
import {
  buildAgyProvider,
  buildProvider,
  editProvider,
  formPresets,
  listProviderModels,
  originsNeedingReload,
  presetLabel,
  probeErrorText,
  testProvider,
  withProvider,
  withProviderPatch,
  withoutProvider,
  type ModelsResult,
  type TestResult,
  providerNeedsReload,
} from "./settings-logic";
import { openAiParams } from "./params/state";
import "./ai-settings.css";

export const saveAi = (ai: ReturnType<typeof getSettings>["ai"]): void => void setSettings({ ai });

// Opt-outs for password managers: the field is plain text (masked by CSS) and says "not a login form" to the known ones.

const NO_MANAGER = {
  type: "text",
  autocomplete: "off",
  autocapitalize: "none",
  autocorrect: "off",
  spellcheck: false,
  "data-1p-ignore": "true",
  "data-lpignore": "true",
  "data-bwignore": "true",
  "data-form-type": "other",
} as const;

type AgyState = AgyView;

/**
 * What main says about the Antigravity CLI; null until it answers (and on the web). `check` (only once the provider was
 * added) also reads the installed version, which starts the program; `status` never does.
 */
function useAgyStatus(
  mode: "status" | "check" = "status",
): [AgyState | null, (s: AgyState) => void] {
  const ai = getPlatform().desktop?.ai?.agy;
  const [status, setStatus] = useState<AgyState | null>(null);
  useEffect(() => {
    let alive = true;
    if (ai)
      void readAgyStatus(ai, mode).then(
        (s) => {
          if (alive) setStatus(s);
        },
        () => undefined,
      );
    return () => {
      alive = false;
    };
  }, [ai, mode]);
  return [status, setStatus];
}

/** The Antigravity CLI: no key or address. Main picks and keeps the program; this page only sees its file name. */
export function AgyCard({ p }: { p: AiProviderConfig }) {
  const ai = getPlatform().desktop?.ai?.agy;
  const [status, setStatus] = useAgyStatus("check");
  const choose = async (): Promise<void> => {
    try {
      const s = await ai?.choose();
      if (s) setStatus(normalizeAgyStatus(s));
    } catch {
      /* the picker failed; the status stays */
    }
  };
  const confirm = async (): Promise<void> => {
    try {
      const s = typeof ai?.confirm === "function" ? await ai.confirm() : undefined;
      if (s) setStatus(normalizeAgyStatus(s));
    } catch {
      /* the dialog failed; the status stays */
    }
  };
  const live = status?.enabled === true && status.available;
  const checked = live && status.version !== null && status.version === status.checkedVersion;
  return (
    <div class="ai-provider" data-testid={`ai-provider-${p.id}`}>
      <header>
        <h4>{p.name}</h4>
      </header>
      {status !== null && !status.enabled ? (
        <p class="settings-note" data-testid="ai-agy-disabled">
          {t(
            "settings.ai.agy.disabled",
            "Unavailable: the Antigravity CLI is switched off in this version, so it is never started.",
          )}
        </p>
      ) : (
        <div class="settings-row">
          <span>{t("settings.ai.agy.program", "Program")}</span>
          <div class="ai-inline">
            <span data-testid="ai-agy-status">
              {status === null
                ? ""
                : status.available
                  ? (status.name ?? "")
                  : t("settings.ai.agy.none", "Not found")}
            </span>
            <button
              type="button"
              class="btn btn--sm"
              data-testid="ai-agy-choose"
              onClick={() => void choose()}
            >
              {t("settings.ai.agy.choose", "Choose…")}
            </button>
          </div>
        </div>
      )}
      {live && status.gated && status.version !== null && !status.confirmed ? (
        <div class="settings-note" data-testid="ai-agy-version">
          <p>
            {t(
              "settings.ai.agy.version",
              "Not checked with this agy version ({version}; checked with {checked}). It may behave differently.",
              { version: status.version, checked: status.checkedVersion },
            )}
          </p>
          {canConfirmAgy(ai) ? (
            <button
              type="button"
              class="btn btn--sm"
              data-testid="ai-agy-confirm"
              onClick={() => void confirm()}
            >
              {t("settings.ai.agy.allow", "Allow this version…")}
            </button>
          ) : null}
        </div>
      ) : null}
      {live && status.gated && status.version === null ? (
        <p class="settings-note" data-testid="ai-agy-unknown">
          {t(
            "settings.ai.agy.unknown",
            "The version of this program could not be read, so it is not started.",
          )}
        </p>
      ) : null}
      <p class="settings-note">
        {t(
          "settings.ai.agy.note",
          "Runs the agy command on this computer; it is limited to text answers. What you send is handled by that program and its account, kept in agy's own history, and may be part of its usage data.",
        )}
        {checked
          ? ` ${t("settings.ai.agy.limits", "It cannot edit files, run commands or browse the web.")}`
          : ""}
      </p>
      <div class="dialog-actions">
        <button
          type="button"
          class="btn btn--sm"
          data-testid={`ai-${p.id}-remove`}
          onClick={() => saveAi(withoutProvider(getSettings().ai, p.id))}
        >
          {t("settings.ai.removeProvider", "Remove provider")}
        </button>
      </div>
    </div>
  );
}

export function ProviderCard({
  p,
  desktop,
  inDialog = false,
}: {
  p: AiProviderConfig;
  desktop: boolean;
  /** Inside the AI settings window the model list and values sit right beside it. */
  inDialog?: boolean;
}) {
  const keys = appKeyStore();
  const [stored, setStored] = useState<boolean | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<"models" | "test" | "key" | null>(null);
  const [models, setModels] = useState<AiModelInfo[]>([]);
  const [modelsRes, setModelsRes] = useState<ModelsResult | null>(null);
  const [testRes, setTestRes] = useState<TestResult | null>(null);
  const [fieldName] = useState(() => `k${Math.random().toString(36).slice(2, 10)}`);
  const alive = useRef(true);
  const probe = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      alive.current = false;
      probe.current?.abort();
    },
    [],
  );

  const refreshStored = (): void => {
    keys.has(p.id).then(
      (v) => alive.current && setStored(v),
      () => alive.current && setStored(false),
    );
  };
  useEffect(refreshStored, [p.id]);

  const saveKey = async (): Promise<void> => {
    const key = draft.trim();
    if (key === "") return;
    setBusy("key");
    try {
      await keys.set(p.id, key, p.rememberKey);
    } catch {
      /* the status below shows what is stored */
    }
    setDraft("");
    setBusy(null);
    refreshStored();
  };
  const removeKey = async (): Promise<void> => {
    setBusy("key");
    try {
      await keys.remove(p.id);
    } catch {
      /* see above */
    }
    setBusy(null);
    refreshStored();
  };
  const setRemember = async (remember: boolean): Promise<void> => {
    saveAi(withProviderPatch(getSettings().ai, p.id, { rememberKey: remember }));
    // Apply to a key already held in this window (the web store can hand it back; the field itself never shows it).
    try {
      const held = await keys.forRequest(p.id);
      if (held !== null) await keys.set(p.id, held, remember);
    } catch {
      /* the choice still applies to the next key */
    }
    refreshStored();
  };

  const reloadNeeded = (): boolean => probeNeedsReload(p, desktop);
  const runModels = async (): Promise<void> => {
    setBusy("models");
    setTestRes(null);
    probe.current?.abort();
    const ctl = (probe.current = new AbortController());
    const res = await listProviderModels(
      currentAiRuntime(),
      getSettings().ai,
      p.id,
      ctl.signal,
      reloadNeeded(),
    );
    if (!alive.current) return;
    setModelsRes(res);
    if (res.ok) setModels(res.models);
    setBusy(null);
  };
  const runTest = async (): Promise<void> => {
    setBusy("test");
    probe.current?.abort();
    const ctl = (probe.current = new AbortController());
    const res = await testProvider(
      currentAiRuntime(),
      getSettings().ai,
      p.id,
      ctl.signal,
      reloadNeeded(),
    );
    if (!alive.current) return;
    setTestRes(res);
    setBusy(null);
  };
  const setModel = (value: string): void => {
    const model = value.trim() === "" ? null : value.trim();
    if (model !== p.model) {
      setTestRes(null);
      saveAi(withProviderPatch(getSettings().ai, p.id, { model }));
    }
  };
  const remove = async (): Promise<void> => {
    saveAi(withoutProvider(getSettings().ai, p.id));
    try {
      await keys.remove(p.id); // removing a provider removes its key
    } catch {
      /* nothing stored */
    }
  };

  const [editing, setEditing] = useState(false);
  const [eName, setEName] = useState(p.name);
  const [eUrl, setEUrl] = useState(p.baseUrl);
  const [eError, setEError] = useState<string | null>(null);
  const [eNote, setENote] = useState<string | null>(null);
  const startEdit = (): void => {
    setEName(p.name);
    setEUrl(p.baseUrl);
    setEError(null);
    setENote(null);
    setEditing(true);
  };
  const saveEdit = async (): Promise<void> => {
    const res = editProvider(
      getSettings().ai,
      p.id,
      { name: eName, baseUrl: eUrl },
      desktop ? "desktop" : "web",
    );
    if (!res.ok) {
      setEError(res.text);
      return;
    }
    if (res.originChanged) {
      // The key was entered for the old server; it is never sent to a different one. Remove it first: the new
      // address is saved only once the key is gone, otherwise the old settings stay.
      try {
        await keys.remove(p.id);
      } catch {
        setEError(
          t(
            "settings.ai.edit.keyRemoveFailed",
            "The stored key could not be removed, so the server was not changed.",
          ),
        );
        return;
      }
    }
    saveAi(res.ai);
    setEError(null);
    setEditing(false);
    if (res.originChanged) {
      setModels([]);
      setModelsRes(null);
      setTestRes(null);
      setENote(
        t(
          "settings.ai.edit.keyCleared",
          "The server changed, so the stored key was removed. Enter the key for the new server.",
        ),
      );
      refreshStored();
    }
  };

  const pid = `ai-${p.id}`;
  let host = p.baseUrl;
  try {
    host = new URL(p.baseUrl).host;
  } catch {
    /* show as is */
  }
  return (
    <div class="ai-provider" data-testid={`ai-provider-${p.id}`}>
      <header>
        <h4>{p.name}</h4>
        <span class="ai-host">{host}</span>
      </header>
      {providerReloadNeeded(p, desktop) && (
        <ReloadNotice testId={`${pid}-reload`} scrollTo={`ai-provider-${p.id}`} />
      )}

      {editing ? (
        <div data-testid={`${pid}-edit-form`}>
          <div class="settings-row">
            <label for={`${pid}-edit-name`}>{t("settings.ai.add.name", "Name")}</label>
            <input
              id={`${pid}-edit-name`}
              data-testid={`${pid}-edit-name`}
              type="text"
              autocomplete="off"
              value={eName}
              onInput={(e) => setEName(e.currentTarget.value)}
            />
          </div>
          {p.kind !== "agy-cli" && (
            <div class="settings-row">
              <label for={`${pid}-edit-url`}>{t("settings.ai.add.url", "Server address")}</label>
              <input
                id={`${pid}-edit-url`}
                data-testid={`${pid}-edit-url`}
                type="text"
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
                aria-invalid={eError !== null}
                value={eUrl}
                onInput={(e) => {
                  setEUrl(e.currentTarget.value);
                  setEError(null);
                }}
              />
            </div>
          )}
          {eError !== null && (
            <p class="settings-note ai-error" role="alert" data-testid={`${pid}-edit-error`}>
              {eError}
            </p>
          )}
          <div class="dialog-actions">
            <button
              type="button"
              class="btn btn--sm"
              data-testid={`${pid}-edit-save`}
              onClick={() => void saveEdit()}
            >
              {t("settings.ai.edit.save", "Save changes")}
            </button>
            <button type="button" class="btn btn--sm" onClick={() => setEditing(false)}>
              {t("settings.ai.edit.cancel", "Cancel")}
            </button>
          </div>
        </div>
      ) : (
        <div class="dialog-actions">
          {p.kind !== "agy-cli" && !inDialog && (
            <button
              type="button"
              class="btn btn--sm"
              data-testid={`${pid}-params`}
              onClick={() => openAiParams(p.id)}
            >
              {t("settings.ai.modelSettings", "Model settings...")}
            </button>
          )}
          <button type="button" class="btn btn--sm" data-testid={`${pid}-edit`} onClick={startEdit}>
            {t("settings.ai.edit", "Edit provider")}
          </button>
        </div>
      )}
      {eNote !== null && (
        <p class="settings-note" role="status" data-testid={`${pid}-edit-note`}>
          {eNote}
        </p>
      )}

      <div class="settings-row">
        <label for={`${pid}-key`}>{t("settings.ai.key", "API key")}</label>
        <div class="ai-inline">
          <input
            {...NO_MANAGER}
            id={`${pid}-key`}
            name={fieldName}
            class="ai-key-input"
            data-testid={`${pid}-key`}
            value={draft}
            placeholder={t("settings.ai.key.placeholder", "Paste a new key")}
            onInput={(e) => setDraft(e.currentTarget.value)}
          />
          <button
            type="button"
            class="btn btn--sm"
            data-testid={`${pid}-key-save`}
            disabled={draft.trim() === "" || busy === "key"}
            onClick={() => void saveKey()}
          >
            {t("settings.ai.key.save", "Save key")}
          </button>
        </div>
      </div>
      <p class="settings-note" role="status" data-testid={`${pid}-key-status`}>
        {stored === null
          ? ""
          : stored
            ? t("settings.ai.key.stored", "Key: stored")
            : t("settings.ai.key.notSet", "Key: not set")}{" "}
        {stored === true && (
          <button
            type="button"
            class="btn btn--sm"
            data-testid={`${pid}-key-remove`}
            disabled={busy === "key"}
            onClick={() => void removeKey()}
          >
            {t("settings.ai.key.remove", "Remove key")}
          </button>
        )}
      </p>
      {desktop ? (
        <p class="settings-note">
          {t("settings.ai.key.keychain", "The key is kept in this computer's keychain.")}
        </p>
      ) : (
        <>
          <div class="settings-row">
            <label for={`${pid}-remember`}>
              {t("settings.ai.remember", "Remember on this device")}
            </label>
            <input
              id={`${pid}-remember`}
              data-testid={`${pid}-remember`}
              type="checkbox"
              aria-describedby={`${pid}-remember-note`}
              checked={p.rememberKey}
              onChange={(e) => void setRemember(e.currentTarget.checked)}
            />
          </div>
          <p id={`${pid}-remember-note`} class="settings-note">
            {t(
              "settings.ai.remember.note",
              "Off: the key is forgotten when you close or reload the app. On: it is kept, encrypted, in this browser.",
            )}
          </p>
        </>
      )}

      <div class="settings-row">
        <label for={`${pid}-model`}>{t("settings.ai.model", "Model")}</label>
        <div class="ai-inline">
          <input
            id={`${pid}-model`}
            data-testid={`${pid}-model`}
            type="text"
            autocomplete="off"
            spellcheck={false}
            list={`${pid}-models`}
            value={p.model ?? ""}
            placeholder={t("settings.ai.model.placeholder", "Pick one or type a model id")}
            onChange={(e) => setModel(e.currentTarget.value)}
          />
          <datalist id={`${pid}-models`}>
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name ?? m.id}
              </option>
            ))}
          </datalist>
          <button
            type="button"
            class="btn btn--sm"
            data-testid={`${pid}-list-models`}
            disabled={busy !== null}
            onClick={() => void runModels()}
          >
            {t("settings.ai.listModels", "List models")}
          </button>
        </div>
      </div>
      {modelsRes && (modelsRes.ok || modelsRes.kind !== "reload") && (
        <p
          class="settings-note ai-result"
          role="status"
          data-ok={modelsRes.ok}
          data-testid={`${pid}-models-result`}
          data-kind={modelsRes.ok ? "ok" : modelsRes.kind}
        >
          {modelsRes.ok
            ? t("settings.ai.models.found", "{n} models found.", { n: modelsRes.models.length })
            : probeErrorText(modelsRes.kind)}
        </p>
      )}

      <div class="settings-row">
        <span>{t("settings.ai.test.label", "Connection")}</span>
        <div class="ai-inline">
          <button
            type="button"
            class="btn btn--sm"
            data-testid={`${pid}-test`}
            disabled={busy !== null}
            onClick={() => void runTest()}
          >
            {t("settings.ai.test", "Test connection")}
          </button>
        </div>
      </div>
      {testRes && (testRes.ok || testRes.kind !== "reload") && (
        <p
          class="settings-note ai-result"
          role="status"
          data-ok={testRes.ok}
          data-testid={`${pid}-test-result`}
          data-kind={testRes.ok ? "ok" : testRes.kind}
        >
          {testRes.ok
            ? t("settings.ai.test.ok", "Works: {model} answered.", { model: testRes.model })
            : probeErrorText(testRes.kind)}
        </p>
      )}

      <div class="dialog-actions">
        <button
          type="button"
          class="btn btn--sm"
          data-testid={`${pid}-remove`}
          onClick={() => void remove()}
        >
          {t("settings.ai.removeProvider", "Remove provider")}
        </button>
      </div>
    </div>
  );
}

/** Why and how to reload before a new server can be used; every open window saves first, and a failed save stops it. */
export function ReloadNotice({ testId, scrollTo }: { testId: string; scrollTo: string }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const go = (): void => {
    setBusy(true);
    setFailed(false);
    reloadApp(scrollTo).catch(() => {
      setBusy(false);
      setFailed(true);
    });
  };
  return (
    <div class="ai-reload" data-testid={testId}>
      <p role="status">
        {probeErrorText("reload")}{" "}
        {t(
          "settings.ai.reload.saved",
          "Everything you have open, in every window, is saved automatically before the reload.",
        )}
      </p>
      {failed && (
        <p class="settings-note ai-error" role="alert" data-testid={`${testId}-failed`}>
          {t("app.reload.failed", "A save failed, so the app was not reloaded.")}
        </p>
      )}
      <div class="ai-reload-actions">
        <button
          type="button"
          class="btn btn--sm"
          data-testid={`${testId}-button`}
          disabled={busy}
          onClick={go}
        >
          {t("settings.ai.reload.now", "Reload now")}
        </button>
      </div>
    </div>
  );
}

export const providerReloadNeeded = (p: AiProviderConfig, desktop: boolean): boolean =>
  providerNeedsReload(p.baseUrl, desktop ? desktopNeedsReloadFor : needsReloadFor);

/** A probe of this provider would be refused until a reload: its own server or another AI server is not admitted yet. */
export function probeNeedsReload(p: AiProviderConfig, desktop: boolean): boolean {
  if (providerReloadNeeded(p, desktop)) return true;
  const ai = getSettings().ai;
  const shellApi = getPlatform().desktop?.shellApi;
  const origins = desktop ? desktopAiOrigins(ai, shellApi) : aiConnectOrigins(ai, "web");
  return originsNeedingReload(origins, desktop ? desktopNeedsReloadFor : needsReloadFor).length > 0;
}

export function AddProvider({ desktop }: { desktop: boolean }) {
  const [agyStatus] = useAgyStatus();
  const presets = formPresets();
  const first = presets[0]!;
  const [presetId, setPresetId] = useState(first.id);
  const [name, setName] = useState(presetLabel(first));
  const [url, setUrl] = useState(first.baseUrl);
  const [error, setError] = useState<string | null>(null);
  const [addedReload, setAddedReload] = useState<string | null>(null);

  const pick = (id: string): void => {
    const p = presets.find((x) => x.id === id);
    if (!p) return;
    setPresetId(id);
    setName(presetLabel(p));
    setUrl(p.baseUrl);
    setError(null);
  };
  const add = (): void => {
    const res = buildProvider(
      getSettings().ai,
      { presetId, name, baseUrl: url },
      desktop ? "desktop" : "web",
    );
    if (!res.ok) {
      setError(res.text);
      return;
    }
    setError(null);
    saveAi(withProvider(getSettings().ai, res.provider));
    setAddedReload(providerReloadNeeded(res.provider, desktop) ? res.provider.id : null);
    pick(first.id);
  };

  return (
    <div data-testid="ai-add-provider">
      <h4>{t("settings.ai.add", "Add provider")}</h4>
      <div class="settings-row">
        <label for="ai-add-preset">{t("settings.ai.add.type", "Type")}</label>
        <select
          id="ai-add-preset"
          data-testid="ai-add-preset"
          value={presetId}
          onChange={(e) => pick(e.currentTarget.value)}
        >
          {presets.map((p) => (
            <option key={p.id} value={p.id}>
              {presetLabel(p)}
            </option>
          ))}
        </select>
      </div>
      <div class="settings-row">
        <label for="ai-add-name">{t("settings.ai.add.name", "Name")}</label>
        <input
          id="ai-add-name"
          data-testid="ai-add-name"
          type="text"
          autocomplete="off"
          value={name}
          onInput={(e) => setName(e.currentTarget.value)}
        />
      </div>
      <div class="settings-row">
        <label for="ai-add-url">{t("settings.ai.add.url", "Server address")}</label>
        <input
          id="ai-add-url"
          data-testid="ai-add-url"
          type="text"
          autocomplete="off"
          autocapitalize="none"
          spellcheck={false}
          placeholder="https://"
          aria-invalid={error !== null}
          aria-describedby={error !== null ? "ai-add-error" : undefined}
          value={url}
          onInput={(e) => {
            setUrl(e.currentTarget.value);
            setError(null);
          }}
        />
      </div>
      {error !== null && (
        <p id="ai-add-error" class="settings-note ai-error" role="alert" data-testid="ai-add-error">
          {error}
        </p>
      )}
      <div class="dialog-actions">
        <button type="button" class="btn" data-testid="ai-add" onClick={add}>
          {t("settings.ai.add.button", "Add")}
        </button>
        {desktop && agyStatus?.enabled === true && buildAgyProvider(getSettings().ai) !== null && (
          <button
            type="button"
            class="btn"
            data-testid="ai-add-agy"
            onClick={() => {
              const agy = buildAgyProvider(getSettings().ai);
              if (agy) saveAi(withProvider(getSettings().ai, agy));
            }}
          >
            {t("settings.ai.agy.add", "Add Antigravity CLI")}
          </button>
        )}
      </div>
      {addedReload !== null && (
        <ReloadNotice testId="ai-add-reload" scrollTo={`ai-provider-${addedReload}`} />
      )}
    </div>
  );
}
