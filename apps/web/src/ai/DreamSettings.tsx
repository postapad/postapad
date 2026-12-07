// Settings > AI > Dreaming: off by default. When on, the AI panel gets an Ideas tab; a run starts only when the user
// presses "Look for ideas" (there is no schedule). Groups listed here are never used.
import { useState } from "preact/hooks";
import {
  clampMaxProposals,
  DREAM_MAX_PROPOSALS_LIMIT,
  type DreamSettings as DreamSettingsValue,
} from "@postapad/core";
import { t } from "../i18n";
import { getSettings } from "../settings/store";
import { saveAi } from "./ProviderCards";

const save = (patch: Partial<DreamSettingsValue>): void =>
  saveAi({ ...getSettings().ai, dream: { ...getSettings().ai.dream, ...patch } });

export function DreamSettings() {
  const dream = getSettings().ai.dream;
  const [exclude, setExclude] = useState(dream.exclude.join(", "));
  return (
    <div data-testid="settings-ai-dream">
      <div class="settings-row">
        <label for="settings-ai-dream-on">
          {t("settings.ai.dream", "Let the AI suggest ideas for my notes (Dreaming)")}
        </label>
        <input
          id="settings-ai-dream-on"
          data-testid="settings-ai-dream-on"
          type="checkbox"
          aria-describedby="settings-ai-dream-note"
          checked={dream.enabled}
          onChange={(e) => save({ enabled: e.currentTarget.checked })}
        />
      </div>
      <p id="settings-ai-dream-note" class="settings-note">
        {t(
          "settings.ai.dream.note",
          "Only when you press “Look for ideas” in the Ideas tab. The notes it looks at are sent to your AI provider, and nothing is changed until you accept it.",
        )}
      </p>
      {dream.enabled && (
        <>
          <div class="settings-row">
            <label for="settings-ai-dream-max">
              {t("settings.ai.dream.max", "Ideas kept per run")}
            </label>
            <input
              id="settings-ai-dream-max"
              data-testid="settings-ai-dream-max"
              type="number"
              min={1}
              max={DREAM_MAX_PROPOSALS_LIMIT}
              value={dream.maxProposals}
              onChange={(e) =>
                save({ maxProposals: clampMaxProposals(Number(e.currentTarget.value)) })
              }
            />
          </div>
          <div class="settings-row">
            <label for="settings-ai-dream-exclude">
              {t("settings.ai.dream.exclude", "Never use these groups")}
            </label>
            <input
              id="settings-ai-dream-exclude"
              data-testid="settings-ai-dream-exclude"
              type="text"
              value={exclude}
              placeholder={t("settings.ai.dream.excludeHint", "private, diary")}
              onInput={(e) => setExclude(e.currentTarget.value)}
              onBlur={() =>
                save({
                  exclude: [
                    ...new Set(
                      exclude
                        .split(",")
                        .map((g) => g.trim())
                        .filter((g) => g !== ""),
                    ),
                  ],
                })
              }
            />
          </div>
        </>
      )}
    </div>
  );
}
