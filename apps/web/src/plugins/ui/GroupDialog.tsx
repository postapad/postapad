// "A plugin wants to create a group" (`notes.create` with `createGroup`): a native modal <dialog>. Only the button
// creates the group; Esc or Cancel declines.
import { useEffect, useRef } from "preact/hooks";
import { t } from "../../i18n";
import { answerGroupRequest, useGroupRequest } from "../group-confirm";

export function GroupDialog() {
  const request = useGroupRequest();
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
    answerGroupRequest(ok);
  };

  return (
    <dialog
      ref={ref}
      class="dialog plugin-group-dialog"
      data-testid="plugin-group-dialog"
      aria-labelledby="plugin-group-title"
      onClose={() => {
        // Esc closes the dialog without a button: that is a refusal.
        if (!answered.current && request) answerGroupRequest(false);
      }}
    >
      {request && (
        <div class="dialog-body">
          <h2 id="plugin-group-title">{t("plugins.group.title", "Create a new group?")}</h2>
          <p>
            {t(
              "plugins.group.body",
              "The plugin {plugin} wants to create the group {group} and add notes to it.",
              { plugin: request.plugin, group: request.group },
            )}
          </p>
          <div class="dialog-actions">
            <button
              type="button"
              class="btn"
              data-testid="plugin-group-decline"
              onClick={() => answer(false)}
            >
              {t("dialog.cancel", "Cancel")}
            </button>
            <button
              type="button"
              class="btn btn--primary"
              data-testid="plugin-group-accept"
              onClick={() => answer(true)}
            >
              {t("plugins.group.accept", "Create group")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
