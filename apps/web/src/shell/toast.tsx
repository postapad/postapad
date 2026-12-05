// Brief confirmations at the bottom of the window ("Saved", "Moved to trash" with Undo). One live region, one
// toast at a time: a new one replaces the shown one. Never holds focus.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";

export interface Toast {
  id: number;
  message: string;
  action?: { label: string; run: () => void };
}

let current: Toast | null = null;
let seq = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
const notify = (): void => listeners.forEach((fn) => fn());

export function dismissToast(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  current = null;
  notify();
}

/** Shows a toast for `ms` milliseconds (an action toast stays longer so it can be reached). */
export function showToast(message: string, action?: Toast["action"], ms?: number): void {
  if (timer) clearTimeout(timer);
  current = { id: ++seq, message, action };
  timer = setTimeout(dismissToast, ms ?? (action ? 7000 : 1800));
  notify();
}

export const getToast = (): Toast | null => current;

export function ToastHost() {
  useLang();
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    listeners.add(fn);
    fn(); // a toast may have been shown between the render and this subscription
    return () => void listeners.delete(fn);
  }, []);
  const toast = current;
  return (
    <div class="toast-host" role="status" aria-live="polite" data-testid="toast-host">
      {toast && (
        <div class="toast" key={toast.id} data-testid="toast">
          <span>{toast.message}</span>
          {toast.action && (
            <button
              type="button"
              class="toast-action"
              data-testid="toast-action"
              onClick={() => {
                const run = toast.action!.run;
                dismissToast();
                run();
              }}
            >
              {toast.action.label}
            </button>
          )}
          <button
            type="button"
            class="toast-close"
            aria-label={t("toast.dismiss", "Dismiss")}
            onClick={dismissToast}
          >
            ×
          </button>
        </div>
      )}
    </div>
  );
}
