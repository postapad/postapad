// The window's AI runtime while the gate is open (AI stays invisible until configured): built when AI becomes available, dropped (running
// jobs cancelled) when it closes. The only writer of the job store is this window's runtime (a single writer keeps job state consistent); the panel and
// `startAiJob` go through it.
import { createAppVaultReader } from "../vault-reader";
import { useEffect, useState } from "preact/hooks";
import type { AiJob } from "@postapad/core";
import { getPlatform } from "../../platform";
import { showToast } from "../../shell/toast";
import { t } from "../../i18n";
import { aiSettings, whenAiAvailable, type GateSource } from "../gate";
import { createAiRuntime, type AiRuntime } from "../runtime";
import {
  createIdbSecretBackend,
  createWrappedSecretStore,
  type SecretStore,
} from "../secret-store";
import { askWebQuery, isAiPanelShown } from "./state";

let runtime: AiRuntime | null = null;
const listeners = new Set<() => void>();
const notify = (): void => listeners.forEach((fn) => fn());

let secrets: SecretStore | null = null;
/** The window's one secret store (so session-only keys are shared by everything that builds a runtime). */
export function webSecretStore(): SecretStore {
  secrets ??= createWrappedSecretStore(createIdbSecretBackend());
  return secrets;
}

export const getAiRuntime = (): AiRuntime | null => runtime;
export const subscribeAiHost = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

export const getAiJobs = (): readonly AiJob[] => runtime?.jobs.getJobs() ?? [];

/** The result of a job (what a later suggestion step reads); nothing in it is applied anywhere. */
export interface AiJobResult {
  id: string;
  state: AiJob["state"];
  text: string;
  thinking: string;
  error: AiJob["error"];
  /** What the job proposes (applied only when the user accepts it) and the user's answer so far. */
  suggestion: AiJob["suggestion"];
  decision: AiJob["decision"];
}
export function getAiJobResult(id: string): AiJobResult | null {
  const j = getAiJobs().find((x) => x.id === id);
  return j
    ? {
        id: j.id,
        state: j.state,
        text: j.text,
        thinking: j.thinking,
        error: j.error,
        suggestion: j.suggestion,
        decision: j.decision,
      }
    : null;
}

/** Tells the user when a job ends while the panel is hidden, and re-renders the panel on every job change. */
function watchFinished(rt: AiRuntime): () => void {
  const last = new Map<string, AiJob["state"]>();
  return rt.jobs.subscribe(() => {
    for (const j of rt.jobs.getJobs()) {
      const prev = last.get(j.id);
      last.set(j.id, j.state);
      if (prev === "running" && (j.state === "done" || j.state === "error") && !isAiPanelShown())
        showToast(t("ai.toast.finished", "An AI task finished."));
    }
    notify();
  });
}

/** Starts following the gate: the runtime exists only while AI is available. Returns the dispose function. */
export function startAiHost(source?: GateSource): () => void {
  return whenAiAvailable(() => {
    const platform = getPlatform();
    if (platform.desktop && !platform.desktop.ai) return undefined; // a shell without the AI bridge
    const rt = createAiRuntime({
      settings: aiSettings,
      platform: platform.desktop?.ai
        ? { kind: "desktop", ai: platform.desktop.ai }
        : { kind: "web", secrets: webSecretStore() },
      vaultReader: createAppVaultReader,
      askWebQuery,
    });
    runtime = rt;
    const off = rt ? watchFinished(rt) : () => undefined;
    notify();
    return () => {
      off();
      rt?.jobs.cancelAll();
      if (runtime === rt) runtime = null;
      notify();
    };
  }, source);
}

/** The current jobs, newest first; re-renders on every change. */
export function useAiJobs(): readonly AiJob[] {
  const [, set] = useState(0);
  useEffect(() => {
    const fn = (): void => set((n) => n + 1);
    const off = subscribeAiHost(fn);
    fn();
    return off;
  }, []);
  return [...getAiJobs()].sort((a, b) => b.seq - a.seq);
}

/** Test hook: install a runtime without the gate. */
export function setAiRuntimeForTests(rt: AiRuntime | null): void {
  runtime = rt;
  notify();
}
