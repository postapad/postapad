// View menu / palette commands for the properties panel and the raw frontmatter in the editor.
import { t } from "../i18n";
import { MENU } from "../commands/builtin";
import { registerCommand, registerMenuItems } from "../commands/registry";
import { getSettings, setSettings } from "../settings";
import { isPropertiesVisible, toggleProperties } from "./store";

export function registerPropertiesCommands(): void {
  registerCommand({
    id: "view.toggleProperties",
    title: () => t("cmd.view.toggleProperties", "Show properties"),
    checked: isPropertiesVisible,
    run: toggleProperties,
  });
  registerCommand({
    id: "view.toggleFrontmatter",
    title: () => t("cmd.view.toggleFrontmatter", "Show frontmatter in editor"),
    checked: () => getSettings().showFrontmatter,
    run: () => void setSettings({ showFrontmatter: !getSettings().showFrontmatter }),
  });
  registerMenuItems(MENU.view, ["-", "view.toggleProperties", "view.toggleFrontmatter"]);
}
