import { useEffect, useState } from "preact/hooks";
import { useLang } from "../i18n";
import { bannerMessages } from "./messages";
import { getDesktopStatus, subscribeDesktopStatus } from "./status";

/** Status of the storage engine and the vault folder, shown only while something is wrong. */
export function DesktopBanner() {
  useLang();
  const [status, setStatus] = useState(getDesktopStatus());
  useEffect(() => subscribeDesktopStatus(() => setStatus(getDesktopStatus())), []);
  const messages = bannerMessages(status);
  if (messages.length === 0) return null;
  return (
    <div class="desktop-banner" role="status" data-testid="desktop-banner">
      {messages.map((m) => (
        <p key={m.kind} data-kind={m.kind}>
          {m.text}
        </p>
      ))}
    </div>
  );
}
