// Messages and questions from the desktop shell (an error, "open this folder as a vault?"), queued for the in-app
// modal. The shell falls back to the OS dialog until this page listens, so listening starts once, early.
import { useLayoutEffect, useState } from "preact/hooks";
import type { ShellQuestion } from "@postapad/core";
import type { DesktopApi } from "../platform";

let queue: readonly ShellQuestion[] = [];
let answer: ((id: number, index: number) => void) | null = null;
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const fn of [...listeners]) fn();
};

/** A plain, bounded copy (the dialog shows text only); null for a question this page cannot show. */
function accept(raw: ShellQuestion): ShellQuestion | null {
  // What arrives over IPC is checked as untrusted values, whatever the type says.
  const q = raw as unknown as Partial<Record<keyof ShellQuestion, unknown>>;
  const buttons = Array.isArray(q.buttons) ? q.buttons.map(String).slice(0, 4) : [];
  const ok = (n: unknown): n is number =>
    typeof n === "number" && Number.isInteger(n) && n >= 0 && n < buttons.length;
  if (typeof q.id !== "number" || !Number.isSafeInteger(q.id) || !ok(q.cancelId)) return null;
  return {
    id: q.id,
    type: q.type === "error" || q.type === "warning" || q.type === "info" ? q.type : "question",
    message: String(q.message),
    detail: String(q.detail),
    buttons,
    defaultId: ok(q.defaultId) ? q.defaultId : q.cancelId,
    cancelId: q.cancelId,
  };
}

/** Starts listening for the shell's questions (once per page). False when the shell has no `dialogs` group. */
export function listenForShellDialogs(api: DesktopApi): boolean {
  const d = api.dialogs;
  if (!d) return false;
  if (answer !== null) return true;
  answer = (id, index) => {
    d.answer(id, index);
  };
  d.onAsk((raw) => {
    const q = accept(raw);
    if (q === null) {
      // Not shown, but answered with the safe button where it has one, so main does not wait for it.
      const r = raw as unknown as { id?: unknown; cancelId?: unknown };
      if (typeof r.id === "number" && Number.isSafeInteger(r.id)) {
        if (typeof r.cancelId === "number" && Number.isInteger(r.cancelId) && r.cancelId >= 0)
          d.answer(r.id, r.cancelId);
      }
      return;
    }
    queue = [...queue, q];
    emit();
  });
  return true;
}

/** The user pressed button `index` of the question on screen. */
export function answerShellDialog(id: number, index: number): void {
  if (!queue.some((q) => q.id === id)) return;
  queue = queue.filter((q) => q.id !== id);
  answer?.(id, index);
  emit();
}

/** The question to show now (the oldest), or null. */
export function currentShellQuestion(): ShellQuestion | null {
  return queue[0] ?? null;
}

/** `currentShellQuestion`, re-rendering when it changes. */
export function useShellQuestion(): ShellQuestion | null {
  const [, tick] = useState(0);
  // Before paint, and once right away: a question queued between the first render and this subscription shows.
  useLayoutEffect(() => {
    const fn = (): void => {
      tick((n) => n + 1);
    };
    listeners.add(fn);
    fn();
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return currentShellQuestion();
}

/** Test hook: forget the queue and the subscription. */
export function resetShellDialogsForTests(): void {
  queue = [];
  answer = null;
  emit();
}
