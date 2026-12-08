// UI pieces shared by "Send to device" (Share dialog) and the Receive dialog: the manager's state as a hook, the
// connection badge, the "continue through the relay?" question and the one-time "Connect to <host>?" gate.
import { useEffect, useState } from "preact/hooks";
import { t } from "../../i18n";
import { shellAllowsRelay } from "../../platform/shell-features";
import { relayAdmitted } from "../pairing/app";
import { confirmHost, hostConfirmed, relayHost, relayList } from "../relays";
import { receiveAlways, shareSessions } from "./app";
import type { SessionPathState } from "./device-session";
import type { QuestionView, ShareSessionsState } from "./manager";
import "./session.css";

export function useShareSessions(): ShareSessionsState {
  const m = shareSessions();
  const [s, setS] = useState(m.getState());
  useEffect(() => {
    const update = (): void => setS(m.getState());
    update();
    return m.subscribe(update);
  }, [m]);
  return s;
}

/** "Direct" or "Relayed (encrypted)": where the data goes now. */
export function PathBadge({ path, testId }: { path: SessionPathState | null; testId: string }) {
  if (path === null) return null;
  const text =
    path === "direct"
      ? t("session.path.direct", "Direct")
      : path === "relayed"
        ? t("session.path.relayed", "Relayed (encrypted)")
        : t("session.path.connecting", "Connecting…");
  return (
    <span class={`session-badge session-badge--${path}`} data-testid={testId} data-path={path}>
      {text}
    </span>
  );
}

/** Asked once per session when no direct connection opened and the relay offers to pass data along. */
export function ForwardQuestion({ q, index }: { q: QuestionView; index: number }) {
  const m = shareSessions();
  return (
    <div class="session-question" role="alert" data-testid={`session-question-${index}`}>
      <p>
        {t(
          "session.forward.ask",
          "A direct connection to {device} could not be made. Continue through the relay? It passes the data along encrypted and cannot read it.",
          { device: q.deviceName },
        )}
      </p>
      <div class="dialog-actions">
        <button
          type="button"
          class="btn"
          data-testid={`session-question-no-${index}`}
          onClick={() => m.answerQuestion(q.key, false)}
        >
          {t("session.forward.no", "Stop")}
        </button>
        <button
          type="button"
          class="btn primary"
          data-testid={`session-question-yes-${index}`}
          onClick={() => m.answerQuestion(q.key, true)}
        >
          {t("session.forward.yes", "Continue through the relay")}
        </button>
      </div>
    </div>
  );
}

/** Enabled relays this page may contact once the user agrees. */
function unconfirmedRelays(): string[] {
  if (!shellAllowsRelay() || receiveAlways()) return [];
  return relayList()
    .filter((r) => r.enabled && relayAdmitted(r.url) && !hostConfirmed(r.url))
    .map((r) => r.url);
}

/** True when at least one enabled relay can be used by this page (agreed to or not). */
export function anyRelayUsable(): boolean {
  return shellAllowsRelay() && relayList().some((r) => r.enabled && relayAdmitted(r.url));
}

/** Asks once per host and page before the first connection for a session; renders nothing once agreed. */
export function SessionHostGate({ purpose }: { purpose: "send" | "receive" }) {
  const [, bump] = useState(0);
  const pending = unconfirmedRelays();
  if (pending.length === 0) return null;
  const hosts = pending.map(relayHost).join(", ");
  return (
    <div class="pair-gate" data-testid="session-gate">
      <p>
        {purpose === "send"
          ? t(
              "session.gate.send",
              "Sending connects to the relay {host} to reach the other device. Connect?",
              { host: hosts },
            )
          : t(
              "session.gate.receive",
              "Receiving connects to the relay {host} so your paired devices can reach this one. Connect?",
              { host: hosts },
            )}
      </p>
      <div class="dialog-actions">
        <button
          type="button"
          class="btn primary"
          data-testid="session-gate-connect"
          onClick={() => {
            for (const url of pending) confirmHost(url);
            bump((n) => n + 1);
            shareSessions().sync();
          }}
        >
          {t("pair.gate.connect", "Connect")}
        </button>
      </div>
    </div>
  );
}

/** Share of chunks done, as a whole percent. */
export const percent = (done: number, total: number): number =>
  total <= 0 ? 0 : Math.min(100, Math.floor((done * 100) / total));
