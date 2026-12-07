// The desktop app's own UI around the shared web app: vault choice, File-menu entries and the status banner.
// Everything here runs only when the platform bridge says the page is hosted by the desktop shell.
import { render } from "preact";
import type { DesktopApi } from "../platform";
import { DesktopBanner } from "./Banner";
import { registerDesktopCommands } from "./commands";
import { listenForOpenedFiles } from "./open-files";
import { CheckVaultDialog } from "./CheckVaultDialog";
import { LicensesDialog } from "./LicensesDialog";
import { mountOpeningBar } from "./OpeningBar";
import { listenForOpening } from "./opening";
import { reportBooted, startDesktopUpdates } from "./update";
import { getSettings } from "../settings";
import { VaultDialog } from "./VaultDialog";
import { VaultScreen } from "./VaultScreen";
import "./desktop.css";

export { openDesktopBackend } from "./backend";

/** Mounts the status banner and the switch dialog beside the app, and adds the menu entries. */
export function startDesktopUi(api: DesktopApi, ready: Promise<unknown>): void {
  registerDesktopCommands(api);
  listenForOpening(api);
  mountOpeningBar();
  listenForOpenedFiles(api, ready);
  startDesktopUpdates(api, { checkOnStart: getSettings().checkUpdatesOnStart });
  const mount = document.createElement("div");
  mount.id = "desktop-status";
  document.body.appendChild(mount);
  render(
    <>
      <DesktopBanner />
      <VaultDialog api={api} />
      <CheckVaultDialog />
      <LicensesDialog />
    </>,
    mount,
  );
}

/** The vault looked fine but could not be opened: the vault screen, with the reason, instead of a scratch store. */
export function showVaultOpenFailure(api: DesktopApi, root: HTMLElement, err: unknown): void {
  console.warn("The vault could not be opened", err);
  void api.vault.current().then(
    (current) =>
      render(<VaultScreen api={api} missing={null} failed={current?.name ?? ""} />, root),
    () => render(<VaultScreen api={api} missing={null} failed="" />, root),
  );
}

/**
 * Whether the app can start: a vault is open and its folder exists. Otherwise the vault screen takes the page
 * (and `false` is returned); choosing a vault reloads the window.
 */
export async function ensureVault(api: DesktopApi, root: HTMLElement): Promise<boolean> {
  listenForOpening(api);
  mountOpeningBar();
  const current = await api.vault.current();
  if (current?.available) return true;
  render(<VaultScreen api={api} missing={current ? current.name : null} />, root);
  reportBooted(api);
  return false;
}
