// The strip under the menu bar while the page runs on a remote vault: read-only, can't reach the server (with "Try now"),
// the connection ended, or the vault could not be opened at startup. Nothing shows while all is well.
import { useEffect, useRef } from "preact/hooks";
import { t, useLang } from "../i18n";
import { showToast } from "../shell/toast";
import { connectErrorText, endedText } from "./connect-messages";
import { retryRemoteNow, setRemoteStatus, useRemoteStatus } from "./remote-status";
import { leaveRemoteVault } from "./remote-switch";
import "./remote.css";

export function RemoteBanner() {
  useLang();
  const s = useRemoteStatus();
  const was = useRef(s.state);
  useEffect(() => {
    if (s.active && was.current !== "open" && s.state === "open")
      showToast(t("remote.toast.back", "Connected to the server again."));
    was.current = s.state;
  }, [s.active, s.state]);

  if (s.startFailed) {
    return (
      <div class="remote-bar remote-bar--bad" role="alert" data-testid="remote-start-failed">
        <span>
          {t(
            "remote.startFailed",
            "Could not open the vault {vault}. Showing your notes on this device. ",
            {
              vault: s.startFailed.vault,
            },
          ) + connectErrorText(s.startFailed.error)}
        </span>
        <button
          type="button"
          class="btn btn--ghost btn--sm"
          data-testid="remote-dismiss"
          onClick={() => setRemoteStatus({ startFailed: null })}
        >
          {t("window.reopen.dismiss", "Dismiss")}
        </button>
      </div>
    );
  }
  if (!s.active) return null;
  if (s.ended) {
    return (
      <div class="remote-bar remote-bar--bad" role="alert" data-testid="remote-ended">
        <span>{endedText(s.ended)}</span>
        <button
          type="button"
          class="btn btn--sm"
          data-testid="remote-leave"
          onClick={() => void leaveRemoteVault()}
        >
          {t("remote.leave", "Back to my notes")}
        </button>
      </div>
    );
  }
  if (s.state !== "open") {
    return (
      <div class="remote-bar remote-bar--warn" role="status" data-testid="remote-offline">
        <span>
          {s.state === "connecting"
            ? t("remote.connecting", "Connecting to the server…")
            : t(
                "remote.offline",
                "Cannot reach the server. Editing is paused and the notes shown may be out of date. Trying again…",
              )}
        </span>
        <button
          type="button"
          class="btn btn--sm"
          data-testid="remote-retry"
          onClick={() => retryRemoteNow()}
        >
          {t("remote.retry", "Try now")}
        </button>
      </div>
    );
  }
  if (s.readOnly) {
    return (
      <div class="remote-bar" role="status" data-testid="remote-readonly">
        <span>
          {s.role === "viewer"
            ? t("remote.viewer", "You can read this vault but not change it.")
            : t("remote.readOnly", "This vault is read-only for now.")}
        </span>
      </div>
    );
  }
  return null;
}
