// The menu in a pane's header: move it up or down among the panes of its slot, to another slot, into a window of its
// own, or close it. Every entry runs a registered command (the Panes menu and the palette run the same ones). A
// narrow window ignores the placements, so it shows only the pane's own `extra` entries there (or no menu).
import { PANE_SLOTS, WINDOWABLE_PANES, paneSlot, type PaneId } from "@postapad/core";
import { getCommand, isEnabled, runCommand } from "../commands/registry";
import { t, useLang } from "../i18n";
import { getSettings } from "../settings";
import { MenuButton, type MenuEntry } from "./menu-button";

/** Keep in sync with the narrow-window breakpoint in shell.css (panes.tsx has the same check). */
const narrow = (): boolean =>
  typeof window !== "undefined" && window.matchMedia("(max-width: 700px)").matches;

interface Entry {
  cmd: string;
  label: string;
}

const entries = (id: PaneId): Entry[] => {
  const here = paneSlot(getSettings().layout, id);
  const slotLabel = {
    left: t("pane.menu.left", "Move to the left side"),
    right: t("pane.menu.right", "Move to the right side"),
    bottom: t("pane.menu.bottom", "Move to the bottom"),
  };
  const out: Entry[] = [
    { cmd: `pane.${id}.up`, label: t("pane.menu.up", "Move up") },
    { cmd: `pane.${id}.down`, label: t("pane.menu.down", "Move down") },
    ...PANE_SLOTS.filter((s) => s !== here).map((s) => ({
      cmd: `pane.${id}.${s}`,
      label: slotLabel[s],
    })),
  ];
  if (WINDOWABLE_PANES.includes(id))
    out.push({ cmd: `pane.${id}.window`, label: t("pane.menu.window", "Open in its own window") });
  if (id !== "groups") out.push({ cmd: `pane.${id}.close`, label: t("pane.menu.close", "Close") });
  return out.filter((e) => getCommand(e.cmd) !== undefined);
};

export function PaneMenuButton({
  pane,
  extra = [],
}: {
  pane: PaneId;
  extra?: readonly MenuEntry[];
}) {
  useLang();
  const own: MenuEntry[] = narrow()
    ? []
    : entries(pane).map((e, i) => {
        const c = getCommand(e.cmd);
        return {
          id: `pane-menu-${e.cmd}`,
          label: e.label,
          disabled: !c || !isEnabled(c),
          sepBefore: i === 0 && extra.length > 0,
          run: () => void runCommand(e.cmd), // the command starts in this click (a window may open only from one)
        };
      });
  const all = [...extra, ...own];
  if (all.length === 0) return null;
  const label = t("pane.menu.label", "Pane menu");
  return (
    <MenuButton
      entries={all}
      label={label}
      testid={`pane-menu-${pane}`}
      menuTestid={`pane-menu-list-${pane}`}
    />
  );
}
