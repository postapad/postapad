import { useEffect, useRef } from "preact/hooks";
import { t, useLang } from "../i18n";
import type { DesktopApi } from "../platform";
import { setVaultDialogOpen, useVaultDialogOpen } from "./dialog-state";
import { VaultPicker } from "./VaultPicker";

/** "Switch vault": the picker in a modal. Native <dialog>: focus trap and Esc come with it. */
export function VaultDialog({ api }: { api: DesktopApi }) {
  useLang();
  const open = useVaultDialogOpen();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="vault-dialog"
      aria-labelledby="vault-dialog-title"
      onClose={() => setVaultDialogOpen(false)}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="vault-dialog-title">{t("desktop.vault.switchTitle", "Switch vault")}</h2>
          <VaultPicker api={api} onDone={() => setVaultDialogOpen(false)} />
          <div class="dialog-actions">
            <button type="button" class="btn" onClick={() => setVaultDialogOpen(false)}>
              {t("desktop.vault.cancel", "Cancel")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
