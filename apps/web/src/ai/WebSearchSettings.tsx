// Settings > AI > Web search: off by default and chosen again for every message. Two ways to search: the provider's own
// tool (Anthropic; the search runs on their side) or a search server of the user's own (SearXNG), which the app asks
// before each query. The server address is a network exception (opt-in, listed in the CSP with its reason), admitted by the
// connect lock at startup, so changing it needs a reload.
import { useState } from "preact/hooks";
import { checkEndpoint, WEB_LIMITS, webSearchOrigins, type AiWebSettings } from "@postapad/core";
import { t } from "../i18n";
import { needsReloadFor } from "../net/connect-lock";
import { getPlatform } from "../platform";
import { getSettings } from "../settings/store";
import { desktopNeedsReloadFor } from "./desktop-transport";
import { saveAi } from "./ProviderCards";
import { endpointReasonText } from "./settings-logic";

const save = (patch: Partial<AiWebSettings>): void =>
  saveAi({ ...getSettings().ai, web: { ...getSettings().ai.web, ...patch } });

export function WebSearchSettings() {
  const ai = getSettings().ai;
  const web = ai.web;
  const desktop = getPlatform().desktop !== null;
  const platform = desktop ? "desktop" : "web";
  const [draft, setDraft] = useState(web.endpoint);
  const [error, setError] = useState<string | null>(null);

  const commit = (): void => {
    const text = draft.trim();
    if (text === "") {
      setError(null);
      if (web.endpoint !== "") save({ endpoint: "" });
      return;
    }
    const ep = checkEndpoint(text, platform);
    if (!ep.ok) {
      setError(endpointReasonText(ep.reason, platform));
      return;
    }
    setError(null);
    setDraft(ep.url);
    if (ep.url !== web.endpoint) save({ endpoint: ep.url });
  };

  const origin = webSearchOrigins(ai, platform)[0];
  const reload =
    origin !== undefined && (desktop ? desktopNeedsReloadFor(origin) : needsReloadFor(origin));

  return (
    <div data-testid="settings-ai-web">
      <div class="settings-row">
        <label for="settings-ai-web-on">{t("settings.ai.web", "Let the AI search the web")}</label>
        <input
          id="settings-ai-web-on"
          data-testid="settings-ai-web-on"
          type="checkbox"
          aria-describedby="settings-ai-web-note"
          checked={web.enabled}
          onChange={(e) => save({ enabled: e.currentTarget.checked })}
        />
      </div>
      <p id="settings-ai-web-note" class="settings-note">
        {t(
          "settings.ai.web.note",
          "Off until you turn it on, and you choose it again for each message. Words from your message can end up in a search, so only use it for things you are happy to look up.",
        )}
      </p>
      {web.enabled && (
        <>
          <div class="settings-row">
            <label for="settings-ai-web-mode">{t("settings.ai.web.mode", "Search with")}</label>
            <select
              id="settings-ai-web-mode"
              data-testid="settings-ai-web-mode"
              value={web.mode}
              onChange={(e) =>
                save({ mode: e.currentTarget.value === "endpoint" ? "endpoint" : "native" })
              }
            >
              <option value="native">
                {t("settings.ai.web.native", "The provider's own search (Claude)")}
              </option>
              <option value="endpoint">
                {t("settings.ai.web.endpointOpt", "My search server (SearXNG)")}
              </option>
            </select>
          </div>
          <p class="settings-note" data-testid="settings-ai-web-disclosure">
            {web.mode === "native"
              ? t(
                  "settings.ai.web.disclosure.native",
                  "With Claude, the search runs on Anthropic's side, so the app cannot show a search before it is made. The searches are listed under the answer. Other providers need a search server.",
                )
              : t(
                  "settings.ai.web.disclosure.endpoint",
                  "The app sends search words to your search server only. Pages are not downloaded, only the short texts the server returns.",
                )}
          </p>
          <div class="settings-row">
            <label for="settings-ai-web-endpoint">
              {t("settings.ai.web.endpoint", "Search server address")}
            </label>
            <input
              id="settings-ai-web-endpoint"
              data-testid="settings-ai-web-endpoint"
              type="text"
              inputMode="url"
              autocomplete="off"
              spellcheck={false}
              placeholder="https://search.example.org"
              value={draft}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.isComposing) commit();
              }}
            />
          </div>
          {error !== null && (
            <p class="settings-note ai-error" role="alert" data-testid="settings-ai-web-error">
              {error}
            </p>
          )}
          {reload && (
            <p class="settings-note" data-testid="settings-ai-web-reload">
              {t("settings.ai.web.reload", "Reload the app to let it reach this search server.")}
            </p>
          )}
          <div class="settings-row">
            <label for="settings-ai-web-ask">
              {t("settings.ai.web.ask", "Ask me before each search")}
            </label>
            <input
              id="settings-ai-web-ask"
              data-testid="settings-ai-web-ask"
              type="checkbox"
              checked={web.askBeforeSearch}
              onChange={(e) => save({ askBeforeSearch: e.currentTarget.checked })}
            />
          </div>
          <div class="settings-row">
            <label for="settings-ai-web-max">
              {t("settings.ai.web.max", "Most searches per answer")}
            </label>
            <input
              id="settings-ai-web-max"
              data-testid="settings-ai-web-max"
              type="number"
              min={1}
              max={WEB_LIMITS.maxSearches}
              value={web.maxSearches}
              onChange={(e) => {
                const n = Number(e.currentTarget.value);
                if (Number.isInteger(n) && n >= 1 && n <= WEB_LIMITS.maxSearches)
                  save({ maxSearches: n });
              }}
            />
          </div>
        </>
      )}
    </div>
  );
}
