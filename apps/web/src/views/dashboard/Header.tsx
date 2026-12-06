// Title, storage pill, search button and the profile chip. (No notifications button, no user chip: P-7.)
import { t, useLang } from "../../i18n";
import { runCommand } from "../../commands/registry";
import { IconButton } from "../../icons/IconButton";
import { ProfileChip } from "../../profiles/ProfileChip";
import { StoragePill } from "./StoragePill";
import { useDash } from "./Shell";

export function Header() {
  useLang();
  const dash = useDash();
  return (
    <header class="dash-header">
      {!dash.docked && (
        <IconButton
          icon="menu"
          size="sm"
          label={t("dash.menu.open", "Open dashboard menu")}
          data-testid="dash-menu"
          onClick={dash.openDrawer}
        />
      )}
      <h3 class="dash-title">{t("views.dashboard", "Dashboard")}</h3>
      <StoragePill />
      <span class="dash-spacer" />
      <IconButton
        icon="search"
        size="sm"
        label={t("dash.search", "Search")}
        data-testid="dash-search"
        onClick={() => void runCommand("view.commandPalette")}
      />
      <ProfileChip answersShortcut={false} />
    </header>
  );
}
