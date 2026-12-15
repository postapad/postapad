// "A plugin wants to connect to a server" (`net.requestOrigin`): a native modal <dialog> that shows the exact origin and
// the plugin's name. Only the button allows it; Esc or Cancel declines.
import { useEffect, useRef } from "preact/hooks";
import { t } from "../../i18n";
import { answerOriginRequest, useOriginRequest } from "../origin-confirm";

export function OriginDialog() {
  const request = useOriginRequest();
  const ref = useRef<HTMLDialogElement>(null);
  const answered = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    answered.current = false;
    if (request && !el.open) el.showModal();
    if (!request && el.open) el.close();
  }, [request]);

  const answer = (ok: boolean): void => {
    answered.current = true;
    answerOriginRequest(ok);
  };

  return (
    <dialog
      ref={ref}
      class="dialog plugin-origin-dialog"
      data-testid="plugin-origin-dialog"
      aria-labelledby="plugin-origin-title"
      onClose={() => {
        if (!answered.current && request) answerOriginRequest(false);
      }}
    >
      {request && (
        <div class="dialog-body">
          <h2 id="plugin-origin-title">{t("plugins.origin.title", "Connect to this server?")}</h2>
          <p>
            {t("plugins.origin.body", "The plugin {plugin} wants to connect to {label}:", {
              plugin: request.plugin,
              label: request.label,
            })}
          </p>
          <p>
            <code data-testid="plugin-origin-value">{request.origin}</code>
          </p>
          {request.replaces !== null && (
            <p>
              {t("plugins.origin.replaces", "This replaces {origin}.", {
                origin: request.replaces,
              })}
            </p>
          )}
          <p>{t("plugins.origin.note", "It can then send and receive data there.")}</p>
          {request.reload === true && (
            <p data-testid="plugin-origin-reload">
              {t(
                "plugins.origin.reload",
                "Reload to apply: the address is used after you reload the page.",
              )}
            </p>
          )}
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              data-testid="plugin-origin-decline"
              onClick={() => answer(false)}
            >
              {t("dialog.cancel", "Cancel")}
            </button>
            <button
              type="button"
              class="btn btn--primary"
              data-testid="plugin-origin-accept"
              onClick={() => answer(true)}
            >
              {t("plugins.origin.accept", "Allow")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
