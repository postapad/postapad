import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import type { DesktopApi } from "../platform";
import {
  changeVault,
  defaultFolderLabel,
  loadVaults,
  openableRecent,
  type VaultChoice,
} from "./vaults";

/**
 * The ways to pick a vault: a folder of the user's choice, the default folder, or one used before. Used by the
 * first-run screen and by the "Switch vault" dialog. A successful pick reloads the window (done by the shell).
 */
export function VaultPicker({ api, onDone }: { api: DesktopApi; onDone?: () => void }) {
  useLang();
  const [choice, setChoice] = useState<VaultChoice | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void loadVaults(api).then((c) => live && setChoice(c));
    return () => {
      live = false;
    };
  }, [api]);

  const run = async (change: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    const ok = await changeVault(change);
    setBusy(false);
    if (ok) onDone?.();
  };
  const recent = choice ? openableRecent(choice.recent, choice.current) : [];
  return (
    <div class="vault-picker" data-testid="vault-picker">
      <div class="vault-actions">
        <button
          type="button"
          class="btn btn--primary"
          data-testid="vault-open-folder"
          disabled={busy}
          onClick={() => void run(() => api.vault.choose())}
        >
          {t("desktop.vault.openFolder", "Open folder…")}
        </button>
        <button
          type="button"
          class="btn"
          data-testid="vault-use-default"
          disabled={busy}
          onClick={() => void run(() => api.vault.openDefault())}
        >
          {t("desktop.vault.useDefault", "Use {folder}", { folder: defaultFolderLabel(api.os) })}
        </button>
      </div>
      {recent.length > 0 && (
        <section aria-labelledby="vault-recent-title">
          <h3 id="vault-recent-title">{t("desktop.vault.recent", "Recent vaults")}</h3>
          <ul class="vault-recent" data-testid="vault-recent">
            {recent.map((v) => (
              <li key={v.id}>
                <span class="vault-name">{v.name}</span>
                {v.available ? (
                  <button
                    type="button"
                    class="btn btn--sm"
                    disabled={busy}
                    onClick={() => void run(() => api.vault.open(v.id))}
                  >
                    {t("desktop.vault.open", "Open")}
                  </button>
                ) : (
                  <span class="vault-missing">
                    {t("desktop.vault.notFound", "Folder not found")}
                  </span>
                )}
                <button
                  type="button"
                  class="btn btn--sm btn--ghost"
                  disabled={busy}
                  title={t(
                    "desktop.vault.forgetHint",
                    "Remove from this list. The folder is not touched.",
                  )}
                  onClick={() =>
                    void api.vault
                      .forget(v.id)
                      .then(() =>
                        setChoice((c) =>
                          c ? { ...c, recent: c.recent.filter((r) => r.id !== v.id) } : c,
                        ),
                      )
                  }
                >
                  {t("desktop.vault.forget", "Remove")}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
