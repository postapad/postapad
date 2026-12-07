// Title and search button. The profile chip and the offline status live in the app shell, not here.
import { t, useLang } from "../../i18n";
import { runCommand } from "../../commands/registry";
import { IconButton } from "../../icons/IconButton";
import { useDash } from "./Shell";

export function Header() {
  useLang();
  const dash = useDash();
  return (
    <header class="dash-header">
      {!dash.docked && (
        <IconButton
          icon="folder"
          size="sm"
          label={t("dash.menu.open", "Open dashboard menu")}
          data-testid="dash-menu"
          onClick={dash.openDrawer}
        />
      )}
      <h3 class="dash-title">{t("views.dashboard", "Dashboard")}</h3>
      <span class="dash-spacer" />
      <IconButton
        icon="search"
        size="sm"
        label={t("dash.search", "Search")}
        data-testid="dash-search"
        onClick={() => void runCommand("view.commandPalette")}
      />
    </header>
  );
}
