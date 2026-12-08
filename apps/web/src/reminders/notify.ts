// Showing one reminder: a system notification when the user allowed it, else a toast inside the app.
// Permission is asked only by `askNotificationPermission`, called when the user turns reminders on.
import { optionalGlobal } from "../optional-env";

export interface Message {
  tag: string;
  title: string;
  body: string;
}

type Perm = NotificationPermission | "unsupported";

export function notificationPermission(): Perm {
  const N = (optionalGlobal as { Notification?: typeof Notification }).Notification;
  return N ? N.permission : "unsupported";
}

/** Asks the browser once; returns the answer. Never called unless the user just turned reminders on. */
export async function askNotificationPermission(): Promise<Perm> {
  const N = (optionalGlobal as { Notification?: typeof Notification }).Notification;
  if (!N) return "unsupported";
  if (N.permission !== "default") return N.permission;
  try {
    return await N.requestPermission();
  } catch {
    return "denied";
  }
}

/** Delivers `m`: a system notification (through the service worker where there is one), else `toast(text)`. */
export async function deliver(m: Message, toast: (text: string) => void): Promise<void> {
  if (notificationPermission() === "granted") {
    try {
      const reg = await optionalGlobal.navigator?.serviceWorker.getRegistration();
      if (reg) {
        await reg.showNotification(m.title, { body: m.body, tag: m.tag });
        return;
      }
      const N = (optionalGlobal as { Notification?: typeof Notification }).Notification!;
      new N(m.title, { body: m.body, tag: m.tag });
      return;
    } catch {
      // fall through to the toast
    }
  }
  toast(`${m.title}: ${m.body}`);
}
