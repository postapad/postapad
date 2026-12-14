// The app's own question "may this plugin create this group?" (`notes.create` with `createGroup`). Requests wait in a
// queue and are shown one at a time; closing the dialog any other way than "Create group" declines.
import { useEffect, useState } from "preact/hooks";

export interface GroupRequest {
  /** Name of the plugin as shown to the user. */
  plugin: string;
  /** Path of the group that does not exist yet. */
  group: string;
}

interface Pending {
  request: GroupRequest;
  resolve(ok: boolean): void;
}

const queue: Pending[] = [];
const listeners = new Set<() => void>();
const notify = (): void => {
  for (const fn of [...listeners]) fn();
};

/** Shows the dialog and resolves with the user's answer. */
export function askNewGroup(request: GroupRequest): Promise<boolean> {
  return new Promise((resolve) => {
    queue.push({ request, resolve });
    notify();
  });
}

/** The request on screen now, or null. */
export const currentGroupRequest = (): GroupRequest | null => queue[0]?.request ?? null;

/** Answers the request on screen. */
export function answerGroupRequest(ok: boolean): void {
  queue.shift()?.resolve(ok);
  notify();
}

export function useGroupRequest(): GroupRequest | null {
  const [v, setV] = useState(currentGroupRequest());
  useEffect(() => {
    const fn = (): void => setV(currentGroupRequest());
    listeners.add(fn);
    fn();
    return () => void listeners.delete(fn);
  }, []);
  return v;
}
