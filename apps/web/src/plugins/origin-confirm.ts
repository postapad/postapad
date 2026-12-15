// The app's own question "may this plugin connect to this server?" (`net.requestOrigin`). Requests wait in a queue and
// are shown one at a time; closing the dialog any other way than "Allow" declines.
import { useEffect, useState } from "preact/hooks";

export interface OriginRequest {
  /** Name of the plugin as shown to the user. */
  plugin: string;
  /** What the plugin calls the slot (its manifest's label). */
  label: string;
  /** The exact origin, normalized by the app. */
  origin: string;
  /** The origin it replaces, when there is one. */
  replaces: string | null;
  /** The answer applies after a reload (a browser tab never widens plugin network access while the page runs). */
  reload?: boolean;
}

interface Pending {
  request: OriginRequest;
  resolve(ok: boolean): void;
}

const queue: Pending[] = [];
const listeners = new Set<() => void>();
const notify = (): void => {
  for (const fn of [...listeners]) fn();
};

/** Shows the dialog and resolves with the user's answer. */
export function askOrigin(request: OriginRequest): Promise<boolean> {
  return new Promise((resolve) => {
    queue.push({ request, resolve });
    notify();
  });
}

export const currentOriginRequest = (): OriginRequest | null => queue[0]?.request ?? null;

export function answerOriginRequest(ok: boolean): void {
  queue.shift()?.resolve(ok);
  notify();
}

export function useOriginRequest(): OriginRequest | null {
  const [v, setV] = useState(currentOriginRequest());
  useEffect(() => {
    const fn = (): void => setV(currentOriginRequest());
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
