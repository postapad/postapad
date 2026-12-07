// The line above "What was sent" that names the three layers of the system prompt, in the order they are sent.
import type { AiSystemLayers } from "@postapad/core";
import { t } from "../../i18n";

const fmt = (n: number): string => n.toLocaleString("en-US");

/** The layers recorded in a request as shown (JSON text), or undefined when there are none or it is not JSON. */
export function layersOfSent(sent: string | undefined): AiSystemLayers | undefined {
  if (sent === undefined) return undefined;
  try {
    const v = (JSON.parse(sent) as { layers?: AiSystemLayers }).layers;
    return v && typeof v.task === "number" ? v : undefined;
  } catch {
    return undefined;
  }
}

export function SentLayers({ layers }: { layers: AiSystemLayers | undefined }) {
  if (!layers) return null;
  const style =
    layers.style === "compact"
      ? t("ai.layers.compact", "short style")
      : t("ai.layers.full", "full style");
  return (
    <p class="chat-note" data-testid="ai-sent-layers">
      {t("ai.layers.title", "System message, in order:")}{" "}
      {t("ai.layers.task", "1. the task ({n} characters)", { n: fmt(layers.task) })}
      {" · "}
      {t("ai.layers.rules", "2. built-in rules, {style} ({n})", {
        style,
        n: fmt(layers.rules),
      })}
      {" · "}
      {t("ai.layers.model", "3. your instructions for this model ({n})", {
        n: fmt(layers.model),
      })}
    </p>
  );
}
