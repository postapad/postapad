// Turning reminders on: the one place that asks the browser for notification permission.
import { setSettings } from "../settings";
import { showToast } from "../shell/toast";
import { t } from "../i18n";
import { askNotificationPermission } from "./notify";

/** Asks for permission (a click of the user just happened), then switches reminders on whatever the answer is. */
export async function turnRemindersOn(): Promise<void> {
  const answer = await askNotificationPermission();
  setSettings({ reminders: true });
  if (answer !== "granted") {
    showToast(
      t(
        "reminders.noPermission",
        "Notifications are not allowed here, so reminders will show inside Postapad.",
      ),
      undefined,
      5000,
    );
  }
}
