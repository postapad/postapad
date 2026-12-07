// Shown when the app throws while starting (for example a broken release): a short message and a Reload button
// instead of a blank page. Plain DOM, no component tree (that may be what failed).
import { t } from "../i18n";
import { reportBootFailed } from "../desktop/update";
import { getPlatform } from "../platform";
import { reloadAfterFailedStart } from "./check";

export function showStartFailure(err: unknown): void {
  console.error("Postapad could not start", err);
  try {
    reportBootFailed(getPlatform().desktop); // desktop: the shell may go back to the previous web layer
  } catch {
    /* no platform bridge: nothing to tell */
  }
  const host = document.getElementById("app") ?? document.body;
  host.replaceChildren();
  const box = document.createElement("div");
  box.className = "start-failure";
  box.setAttribute("role", "alert");
  box.dataset.testid = "start-failure";
  const EN_MESSAGE =
    "Postapad could not start. Your notes stay on this device. Reload to try again; if a newer version is ready, it is used.";
  let message = EN_MESSAGE;
  let reload = "Reload";
  try {
    message = t(
      "update.startFailed",
      "Postapad could not start. Your notes stay on this device. Reload to try again; if a newer version is ready, it is used.",
    );
    reload = t("update.startReload", "Reload");
  } catch {
    /* the language layer may be what failed: English */
  }
  const p = document.createElement("p");
  p.textContent = message;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn--primary";
  btn.textContent = reload;
  btn.addEventListener("click", () => {
    btn.disabled = true;
    void reloadAfterFailedStart();
  });
  box.append(p, btn);
  host.append(box);
}
