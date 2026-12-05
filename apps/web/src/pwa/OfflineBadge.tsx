import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { getOfflineState, subscribeOffline } from "./offline";
import "./pwa.css";

/** Small status line: "Preparing offline n%" while caching, then "Ready offline". Hidden otherwise. */
export function OfflineBadge() {
  useLang();
  const [state, setState] = useState(getOfflineState());
  useEffect(() => {
    const off = subscribeOffline(() => setState(getOfflineState()));
    setState(getOfflineState()); // the state may have changed between the first render and this subscription
    return off;
  }, []);
  if (state.phase === "preparing") {
    return (
      <div class="offline-badge" role="status" data-state="preparing">
        {t("pwa.preparing", "Preparing offline {percent}%", { percent: state.percent })}
      </div>
    );
  }
  if (state.phase === "ready") {
    return (
      <div class="offline-badge" role="status" data-state="ready">
        {t("pwa.ready", "Ready offline")}
      </div>
    );
  }
  return null;
}
