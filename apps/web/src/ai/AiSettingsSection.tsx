// Settings > AI: the on/off switches, which provider each skill uses, and a button to the AI settings window, where
// providers, keys, models and per-model values are managed. While AI is off this is the only AI surface in the app
// (it is how AI is turned on).
import { useEffect, useState } from "preact/hooks";
import { providerForTask } from "@postapad/core";
import { t } from "../i18n";
import { getSkillRegistry } from "./skills";
import { skillLabel } from "./skills/display";
import { getPlatform } from "../platform";
import { getSettings } from "../settings/store";
import { disclosureHosts, withDefaultProvider, withEnabled, withTaskPref } from "./settings-logic";
import { saveAi } from "./ProviderCards";
import { DreamSettings } from "./DreamSettings";
import { WebSearchSettings } from "./WebSearchSettings";
import { openAiParams } from "./params/state";
import { getChatController, useChatState } from "./chat/host";
import "./ai-settings.css";

/** "Chats on this device: N (size)": read from the chats database once this section is shown while AI is on. */
function ChatStorageRow() {
  const state = useChatState();
  const ctl = getChatController();
  useEffect(() => {
    void ctl?.start();
  }, [ctl]);
  if (!ctl || !state.ready) return null;
  const kb = Math.max(1, Math.round(state.totalChars / 1000));
  return (
    <p class="settings-note" data-testid="ai-chat-storage">
      {t("settings.ai.chatStorage", "Chats on this device: {n} ({kb} KB of text)", {
        n: state.list.length + state.trashed.length,
        kb,
      })}
    </p>
  );
}

function SkillChoices({ ai }: { ai: ReturnType<typeof getSettings>["ai"] }) {
  const reg = getSkillRegistry();
  const [, bump] = useState(0);
  useEffect(() => reg.onChange(() => bump((n) => n + 1)), [reg]);
  const skills = reg.listSkills();
  if (ai.providers.length === 0) return null;
  return (
    <div data-testid="ai-skill-choices">
      <h4>{t("settings.ai.skills", "Provider per skill")}</h4>
      {[
        ...skills.map((entry) => ({ id: entry.skill.id, label: skillLabel(entry) })),
        { id: "chat", label: t("settings.ai.chatTask", "Chat") },
      ].map((skill) => {
        const pref = Object.hasOwn(ai.tasks, skill.id) ? ai.tasks[skill.id] : undefined;
        const provider = pref?.provider ?? "default";
        const sid = `ai-skill-${skill.id}`;
        return (
          <div class="settings-row" key={skill.id}>
            <label for={`${sid}-provider`}>{skill.label}</label>
            <div class="ai-inline">
              <select
                id={`${sid}-provider`}
                data-testid={`${sid}-provider`}
                value={provider}
                onChange={(e) =>
                  saveAi(
                    withTaskPref(
                      getSettings().ai,
                      skill.id,
                      e.currentTarget.value,
                      pref?.model ?? null,
                    ),
                  )
                }
              >
                <option value="default">
                  {t("settings.ai.skills.default", "Default provider")}
                </option>
                <option value="ask">{t("settings.ai.default.ask", "Ask each time")}</option>
                {ai.providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {provider !== "default" && provider !== "ask" && (
                <input
                  data-testid={`${sid}-model`}
                  type="text"
                  autocomplete="off"
                  spellcheck={false}
                  aria-label={t("settings.ai.model", "Model")}
                  placeholder={t("settings.ai.skills.model", "Provider's model")}
                  value={pref?.model ?? ""}
                  onChange={(e) =>
                    saveAi(
                      withTaskPref(getSettings().ai, skill.id, provider, e.currentTarget.value),
                    )
                  }
                />
              )}
            </div>
          </div>
        );
      })}
      <ChatStorageRow />
    </div>
  );
}

export function AiSettingsSection() {
  const ai = getSettings().ai;
  const platform = getPlatform();
  const desktop = platform.desktop !== null;
  if (platform.desktop && !platform.desktop.ai) {
    // A shell older than the AI bridge: nothing here could work.
    return (
      <section aria-labelledby="settings-ai" data-testid="settings-ai">
        <h3 id="settings-ai">{t("settings.section.ai", "AI")}</h3>
        <p class="settings-note" data-testid="settings-ai-update">
          {t("settings.ai.updateApp", "Update the desktop app to use AI")}
        </p>
      </section>
    );
  }
  const kind = desktop ? "desktop" : "web";

  const hosts = disclosureHosts(ai, kind);

  return (
    <section aria-labelledby="settings-ai" data-testid="settings-ai">
      <h3 id="settings-ai">{t("settings.section.ai", "AI")}</h3>
      <div class="settings-row">
        <label for="settings-ai-enabled">{t("settings.ai.enabled", "Use AI features")}</label>
        <input
          id="settings-ai-enabled"
          data-testid="settings-ai-enabled"
          type="checkbox"
          aria-describedby="settings-ai-enabled-note"
          checked={ai.enabled}
          onChange={(e) => saveAi(withEnabled(getSettings().ai, e.currentTarget.checked))}
        />
      </div>
      <p id="settings-ai-enabled-note" class="settings-note">
        {t(
          "settings.ai.enabled.note",
          "Off by default. Nothing is sent anywhere until you turn this on, add a provider and start a task yourself. The one exception is the optional automatic titles below, which are off by default too.",
        )}
      </p>

      <div class="settings-row" data-testid="settings-ai-providers">
        <span id="settings-ai-providers-note">
          {t(
            "settings.ai.providers.note",
            "AI providers and models are set up in the AI settings window",
          )}
        </span>
        <button
          type="button"
          class="btn btn--sm"
          data-testid="settings-ai-open"
          aria-describedby="settings-ai-providers-note"
          onClick={() => openAiParams(null)}
        >
          {t("settings.ai.providers.open", "Open")}
        </button>
      </div>

      <div class="settings-row">
        <label for="settings-ai-default">{t("settings.ai.default", "Default provider")}</label>
        <select
          id="settings-ai-default"
          data-testid="settings-ai-default"
          value={ai.defaultProvider ?? ""}
          onChange={(e) =>
            saveAi(withDefaultProvider(getSettings().ai, e.currentTarget.value || null))
          }
        >
          <option value="">{t("settings.ai.default.ask", "Ask each time")}</option>
          {ai.providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>

      <SkillChoices ai={ai} />

      <div class="settings-row">
        <label for="settings-ai-ctx">
          {t("settings.ai.quick.context", "Show AI in the note context menu")}
        </label>
        <input
          id="settings-ai-ctx"
          data-testid="settings-ai-ctx"
          type="checkbox"
          checked={ai.quickAccess.contextMenu}
          onChange={(e) =>
            saveAi({
              ...getSettings().ai,
              quickAccess: {
                ...getSettings().ai.quickAccess,
                contextMenu: e.currentTarget.checked,
              },
            })
          }
        />
      </div>
      <div class="settings-row">
        <label for="settings-ai-sel">
          {t("settings.ai.quick.selection", "Show AI actions next to a text selection")}
        </label>
        <input
          id="settings-ai-sel"
          data-testid="settings-ai-sel"
          type="checkbox"
          checked={ai.quickAccess.selection}
          onChange={(e) =>
            saveAi({
              ...getSettings().ai,
              quickAccess: { ...getSettings().ai.quickAccess, selection: e.currentTarget.checked },
            })
          }
        />
      </div>
      <div class="settings-row">
        <label for="settings-ai-explore">
          {t("settings.ai.explore", "Let skills explore my notes")}
        </label>
        <input
          id="settings-ai-explore"
          data-testid="settings-ai-explore"
          type="checkbox"
          aria-describedby="settings-ai-explore-note"
          checked={ai.explore}
          onChange={(e) => saveAi({ ...getSettings().ai, explore: e.currentTarget.checked })}
        />
      </div>
      <p id="settings-ai-explore-note" class="settings-note">
        {t(
          "settings.ai.explore.note",
          "A skill that asks for it may read other notes of the vault, a few at a time, to answer. Only the notes it reads are sent.",
        )}
      </p>

      <div class="settings-row">
        <label for="settings-ai-autotitle">
          {t("settings.ai.autoTitle", "Suggest titles for untitled notes")}
        </label>
        <input
          id="settings-ai-autotitle"
          data-testid="settings-ai-autotitle"
          type="checkbox"
          aria-describedby="settings-ai-autotitle-note"
          checked={ai.autoTitle}
          onChange={(e) => saveAi({ ...getSettings().ai, autoTitle: e.currentTarget.checked })}
        />
      </div>
      <p id="settings-ai-autotitle-note" class="settings-note">
        {t(
          "settings.ai.autoTitle.note",
          "When you leave a note you edited that has no proper title, its text is sent to the provider to ask for one. The idea shows quietly above the note and is used only if you accept it.",
        )}
      </p>
      {ai.autoTitle && ai.providers.length > 0 && providerForTask(ai, "title") === "ask" && (
        <div class="settings-row">
          <label for="settings-ai-autotitle-provider">
            {t("settings.ai.autoTitle.provider", "Provider for titles")}
          </label>
          <select
            id="settings-ai-autotitle-provider"
            data-testid="settings-ai-autotitle-provider"
            value=""
            onChange={(e) =>
              e.currentTarget.value !== "" &&
              saveAi(withTaskPref(getSettings().ai, "title", e.currentTarget.value, null))
            }
          >
            <option value="">
              {t("settings.ai.autoTitle.choose", "Choose one to start suggesting")}
            </option>
            {ai.providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
      )}

      <WebSearchSettings />

      <DreamSettings />

      <p class="settings-note" data-testid="settings-ai-disclosure">
        {hosts.length > 0
          ? t("settings.ai.disclosure", "Text you send goes to {hosts}.", {
              hosts: hosts.join(", "),
            })
          : t(
              "settings.ai.disclosure.none",
              "Text you send goes only to the provider you set up, and only when you start a task.",
            )}
        {ai.web.enabled &&
          " " +
            t(
              "settings.ai.disclosure.web",
              "Web search is on: words for a search can be sent to the search service you chose when you use it for a message.",
            )}
        {ai.autoTitle &&
          " " +
            t(
              "settings.ai.disclosure.auto",
              "Exception: with automatic titles on, the text of an untitled note is also sent when you leave it.",
            )}
      </p>
    </section>
  );
}
