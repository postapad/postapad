// Mounted once in the main window: starts listening at start-up when "Receive while the app is open" is on, follows
// settings changes, and opens the Receive dialog when a paired device offers something (every offer needs the
// user's Accept) or a question waits that no open window shows.
import { useEffect } from "preact/hooks";
import { subscribeSettings } from "../../settings/store";
import {
  existingShareSessions,
  receiveAlways,
  shareSessions,
  whenShareSessions,
} from "../session/app";
import { ReceiveDialog } from "./ReceiveDialog";
import { closeReceive, openReceive, receiveOpen, sendPanelDevice } from "./ui-state";

export function ReceiveHost() {
  useEffect(() => {
    if (receiveAlways()) shareSessions().sync();
    let wasOn = receiveAlways();
    const offSettings = subscribeSettings(() => {
      const on = receiveAlways();
      // Nothing is created for a settings change unless sharing sessions are in use or receiving was just turned on.
      if (on || wasOn || existingShareSessions()) shareSessions().sync();
      wasOn = on;
    });
    return offSettings;
  }, []);

  useEffect(() => {
    let off: (() => void) | null = null;
    let seen = new Set<string>();
    // The dialog was opened only for a relay question: it closes again once the question is answered, so it does not
    // stay over a live note's invitation.
    let openedForQuestion = false;
    const cancel = whenShareSessions((m) => {
      off = m.subscribe(() => {
        const s = m.getState();
        const keys = new Set([
          ...s.offers.map((o) => o.key),
          // A question for a live note is shown with the live note's own strip; it does not open this dialog.
          ...s.questions
            .filter((q) => q.deviceId !== sendPanelDevice() && !q.live)
            .map((q) => q.key),
        ]);
        const fresh = [...keys].some((k) => !seen.has(k));
        if (fresh) {
          openedForQuestion = !receiveOpen() && s.offers.length === 0;
          openReceive();
        }
        if (openedForQuestion && (s.offers.length > 0 || s.receiving.length > 0))
          openedForQuestion = false;
        if (openedForQuestion && keys.size === 0 && seen.size > 0) {
          openedForQuestion = false;
          closeReceive();
        }
        seen = keys;
      });
    });
    return () => {
      cancel();
      off?.();
    };
  }, []);

  return <ReceiveDialog />;
}
