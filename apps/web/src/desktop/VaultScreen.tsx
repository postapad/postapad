import { LogoMark } from "../brand/LogoMark";
import { t, useLang } from "../i18n";
import type { DesktopApi } from "../platform";
import { VaultPicker } from "./VaultPicker";

/** First run, or the vault folder is gone: the only screen until a vault is open. */
export function VaultScreen({
  api,
  missing,
  failed = null,
}: {
  api: DesktopApi;
  missing: string | null;
  failed?: string | null;
}) {
  useLang();
  return (
    <main class="vault-screen" data-testid="vault-screen">
      <LogoMark size={56} class="vault-logo" />
      <h1>{t("desktop.vault.title", "Where should your notes live?")}</h1>
      <p>
        {t(
          "desktop.vault.intro",
          "Postapad keeps every note as a Markdown file in a folder on this computer. Nothing is uploaded.",
        )}
      </p>
      {missing !== null && (
        <p class="vault-warning" role="alert" data-testid="vault-missing">
          {t("desktop.vault.missing", "The folder of “{name}” was not found.", { name: missing })}
        </p>
      )}
      {failed !== null && (
        <p class="vault-warning" role="alert" data-testid="vault-open-failed">
          {t(
            "desktop.vault.openFailed",
            "The notes folder could not be opened. Choose a folder to continue.",
          )}
        </p>
      )}
      <VaultPicker api={api} />
    </main>
  );
}
