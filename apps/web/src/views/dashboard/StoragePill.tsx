// Where the notes live, as one small pill (read-only, vault folder, ready offline, preparing, on this device).
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { canWrite, getBackend, useNotesRevision } from "./notes-state";
import { getOfflineState, subscribeOffline } from "../../pwa/offline";

type Tone = "warn" | "ok" | "neutral";

export function StoragePill() {
  useLang();
  useNotesRevision();
  const [offline, setOffline] = useState(getOfflineState());
  useEffect(() => {
    const off = subscribeOffline(() => setOffline(getOfflineState()));
    setOffline(getOfflineState());
    return off;
  }, []);
  let kind: string | null = null;
  try {
    kind = getBackend().capabilities.kind;
  } catch {
    kind = null; // not started yet
  }
  let tone: Tone = "neutral";
  let text = t("dash.status.local", "On this device");
  if (!canWrite() && kind !== null) {
    tone = "warn";
    text = t("dash.status.readOnly", "Read-only");
  } else if (kind === "electron-folder") {
    tone = "ok";
    text = t("dash.status.folder", "Vault folder");
  } else if (offline.phase === "ready") {
    tone = "ok";
    text = t("dash.status.readyOffline", "Ready offline");
  } else if (offline.phase === "preparing") {
    text = t("dash.status.preparing", "Preparing offline {percent}%", { percent: offline.percent });
  }
  return (
    <span class="dash-pill" data-tone={tone} data-testid="dash-status" role="status">
      <span class="dash-pill-dot" aria-hidden="true" />
      {text}
    </span>
  );
}
