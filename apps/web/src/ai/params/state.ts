// Open/close state of the model settings dialog (not persisted). `openAiParams` may name the provider (and model)
// to show first, e.g. from a provider card in Settings > AI.
import { useEffect, useState } from "preact/hooks";
import type { AiParamKey } from "@postapad/core";

export interface AiParamsTarget {
  provider: string | null;
  model?: string | null;
  /** A field to bring into view and focus (e.g. from a job that hit the length limit). */
  focus?: AiParamKey;
  /** Start with the provider's address, key and connection block open (e.g. after a reload it asked for). */
  manage?: boolean;
}

let target: AiParamsTarget | null = null;
/** Bumped on every open, so a second open of the same target starts fresh. */
let opens = 0;
const listeners = new Set<() => void>();
const notify = (): void => listeners.forEach((fn) => fn());

export function openAiParams(
  provider: string | null = null,
  model?: string | null,
  focus?: AiParamKey,
  manage?: boolean,
): void {
  target = model === undefined ? { provider } : { provider, model };
  if (focus !== undefined) target.focus = focus;
  if (manage === true) target.manage = true;
  opens++;
  notify();
}

export function closeAiParams(): void {
  if (target === null) return;
  target = null;
  notify();
}

export const isAiParamsOpen = (): boolean => target !== null;

/** The open target (null while closed) and the open count (a key for a fresh form). */
export function useAiParams(): { target: AiParamsTarget | null; opens: number } {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = (): void => bump((n) => n + 1);
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  return { target, opens };
}
