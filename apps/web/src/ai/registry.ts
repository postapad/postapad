// Provider registry: kind -> factory (P-3). Instances are built lazily and only while the gate is open, so with AI
// off no provider object exists (C-1). Real adapters register themselves by kind when they land.
import { isAgyEnabled } from "./agy-state";
import {
  AiError,
  isAiAvailable,
  providerUsable,
  type AiPlatform,
  type AiProvider,
  type AiProviderConfig,
  type AiProviderDeps,
  type AiProviderFactory,
  type AiProviderKind,
  type AiSettings,
} from "@postapad/core";
import { t } from "../i18n";

export interface ProviderRegistry {
  registerKind(kind: AiProviderKind, factory: AiProviderFactory): void;
  hasKind(kind: AiProviderKind): boolean;
  /**
   * The provider instance for `providerId`, built on first use and rebuilt when its configuration changes.
   * Throws `AiError("config")` while AI is unavailable or the provider is unknown/unusable, and
   * `AiError("unsupported")` when no adapter is registered for its kind.
   */
  get(ai: AiSettings, providerId: string): AiProvider;
  /** Drops instances whose provider was removed or whose gate closed. */
  prune(ai: AiSettings): void;
  /** Number of live instances (tests, debug). */
  size(): number;
}

const sameConfig = (a: AiProviderConfig, b: AiProviderConfig): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

export function createProviderRegistry(
  deps: AiProviderDeps,
  platform: AiPlatform = "web",
): ProviderRegistry {
  const factories = new Map<AiProviderKind, AiProviderFactory>();
  const live = new Map<string, AiProvider>();

  return {
    registerKind(kind, factory) {
      factories.set(kind, factory);
      for (const [id, p] of live) if (p.config.kind === kind) live.delete(id);
    },
    hasKind: (kind) => factories.has(kind),
    get(ai, providerId) {
      if (!isAiAvailable(ai, platform, isAgyEnabled()))
        throw new AiError("config", t("ai.error.unavailable", "AI is not available."));
      const config = ai.providers.find((p) => p.id === providerId);
      if (!config || !providerUsable(config, platform, isAgyEnabled())) {
        throw new AiError(
          "config",
          t("ai.error.providerUnavailable", "That provider is not available."),
        );
      }
      const cached = live.get(providerId);
      if (cached && sameConfig(cached.config, config)) return cached;
      const factory = factories.get(config.kind);
      if (!factory)
        throw new AiError(
          "unsupported",
          t("ai.error.kindUnsupported", "This provider type is not supported here."),
        );
      const made = factory(config, deps);
      live.set(providerId, made);
      return made;
    },
    prune(ai) {
      const open = isAiAvailable(ai, platform, isAgyEnabled());
      for (const id of [...live.keys()]) {
        if (!open || !ai.providers.some((p) => p.id === id)) live.delete(id);
      }
    },
    size: () => live.size,
  };
}
