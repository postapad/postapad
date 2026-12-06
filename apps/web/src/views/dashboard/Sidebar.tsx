// Dashboard sidebar: brand, navigation, top-level groups, profiles, footer. Counts and the goal card are seams.
import { activeProfiles } from "@postapad/core";
import type { ComponentChildren } from "preact";
import { t, useLang } from "../../i18n";
import { runCommand } from "../../commands/registry";
import { Icon, type IconName } from "../../icons/Icon";
import { setBoardVisible } from "../../board/store";
import { setView } from "../../notes/store";
import { activeProfileId } from "../../profiles/active";
import { switchProfile } from "../../profiles/commands";
import { currentProfile, profileLabel, useRegistry } from "../../profiles/view";
import { closeViews, openView } from "../store";
import { NavCount } from "./counts";
import { GoalSlot } from "./GoalCard";
import { useDash } from "./Shell";
import { allEntries, useNotesRevision } from "./notes-state";
import { getDashState, setGroup, setTab, subscribeDash } from "./state";
import { useEffect, useState } from "preact/hooks";
import type { DashboardTab } from "@postapad/core";

function useDashState() {
  const [, set] = useState(0);
  useEffect(() => subscribeDash(() => set((n) => n + 1)), []);
  return getDashState();
}

/** Top-level group names that hold notes (a group with only subgroups still shows). */
function topGroups(): string[] {
  const seen = new Set<string>();
  for (const e of allEntries()) {
    if (e.trashedAt !== null || e.group === "") continue;
    seen.add(e.group.split("/")[0]!);
  }
  return [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function NavButton(p: {
  icon: IconName;
  label: string;
  active?: boolean;
  testid: string;
  onClick: () => void;
  children?: ComponentChildren;
}) {
  return (
    <button
      type="button"
      class="dash-nav-item"
      data-active={p.active ? "true" : "false"}
      aria-current={p.active ? "true" : undefined}
      data-testid={p.testid}
      onClick={p.onClick}
    >
      <Icon name={p.icon} size="sm" />
      <span class="dash-nav-label">{p.label}</span>
      {p.children}
    </button>
  );
}

export function Sidebar() {
  useLang();
  useNotesRevision();
  const st = useDashState();
  const dash = useDash();
  const r = useRegistry();
  const cur = currentProfile(r);
  const groups = topGroups();
  const after = (fn: () => void) => () => {
    fn();
    dash.closeDrawer();
  };
  const tab = (id: DashboardTab) =>
    after(() => {
      setGroup(null);
      setTab(id);
    });
  const noGroup = st.filter.group === null;
  return (
    <div class="dash-side">
      <div class="dash-brand">
        <span class="dash-logo" aria-hidden="true">
          P
        </span>
        <div class="dash-brand-text">
          <span class="dash-brand-name">{t("dash.brand.app", "Postapad")}</span>
          <span class="dash-brand-sub">{profileLabel(cur)}</span>
        </div>
      </div>
      <nav class="dash-nav" aria-label={t("dash.nav.title", "Views")}>
        <h4 class="dash-nav-title">{t("dash.nav.title", "Views")}</h4>
        <NavButton
          icon="folder"
          label={t("dash.nav.all", "All notes")}
          active={st.tab === "all" && noGroup}
          testid="dash-nav-all"
          onClick={tab("all")}
        >
          <NavCount kind="all" />
        </NavButton>
        <NavButton
          icon="pin"
          label={t("dash.nav.pinned", "Pinned")}
          active={st.tab === "pinned" && noGroup}
          testid="dash-nav-pinned"
          onClick={tab("pinned")}
        >
          <NavCount kind="pinned" />
        </NavButton>
        <NavButton
          icon="archive"
          label={t("dash.nav.archive", "Archive")}
          active={st.tab === "archived" && noGroup}
          testid="dash-nav-archive"
          onClick={tab("archived")}
        >
          <NavCount kind="archive" />
        </NavButton>
        <NavButton
          icon="board"
          label={t("dash.nav.board", "Board")}
          testid="dash-nav-board"
          onClick={after(() => {
            closeViews();
            setBoardVisible(true);
          })}
        />
        <NavButton
          icon="check"
          label={t("dash.nav.checklist", "Checklist")}
          testid="dash-nav-checklist"
          onClick={after(() => openView("checkboxes"))}
        />
        <NavButton
          icon="restore"
          label={t("dash.nav.recent", "Recent changes")}
          testid="dash-nav-recent"
          onClick={after(() => openView("recent"))}
        />
        <NavButton
          icon="paperclip"
          label={t("dash.nav.links", "Links maintenance")}
          testid="dash-nav-links"
          onClick={after(() => openView("links"))}
        />
        <NavButton
          icon="trash"
          label={t("dash.nav.trash", "Trash")}
          testid="dash-nav-trash"
          onClick={after(() => {
            closeViews();
            setBoardVisible(false);
            setView("trash");
          })}
        >
          <NavCount kind="trash" />
        </NavButton>
      </nav>
      {groups.length > 0 && (
        <nav class="dash-nav" aria-label={t("dash.groups.title", "Groups")}>
          <h4 class="dash-nav-title">{t("dash.groups.title", "Groups")}</h4>
          {groups.map((g) => (
            <NavButton
              key={g}
              icon="folder"
              label={g}
              active={st.filter.group === g}
              testid="dash-nav-group"
              onClick={after(() => setGroup(g))}
            >
              <NavCount group={g} />
            </NavButton>
          ))}
        </nav>
      )}
      {activeProfiles(r).length > 1 && (
        <nav class="dash-nav" aria-label={t("dash.profiles.title", "Profiles")}>
          <h4 class="dash-nav-title">{t("dash.profiles.title", "Profiles")}</h4>
          {activeProfiles(r).map((p) => (
            <button
              key={p.id}
              type="button"
              class="dash-nav-item"
              data-active={p.id === activeProfileId() ? "true" : "false"}
              aria-current={p.id === activeProfileId() ? "true" : undefined}
              data-testid="dash-nav-profile"
              onClick={() => void switchProfile(p.id)}
            >
              <span class="profile-dot" data-pcolor={p.color} aria-hidden="true" />
              <span class="dash-nav-label">{profileLabel(p)}</span>
            </button>
          ))}
        </nav>
      )}
      <div class="dash-side-spacer" />
      <div class="dash-side-foot">
        <GoalSlot />
        <button
          type="button"
          class="dash-nav-item"
          data-testid="dash-foot-settings"
          onClick={after(() => void runCommand("app.settings"))}
        >
          <Icon name="settings" size="sm" />
          <span class="dash-nav-label">{t("dash.footer.settings", "Settings")}</span>
        </button>
        <button
          type="button"
          class="dash-nav-item"
          data-testid="dash-foot-help"
          onClick={after(() => void runCommand("help.shortcuts"))}
        >
          <span class="dash-nav-q" aria-hidden="true">
            ?
          </span>
          <span class="dash-nav-label">{t("dash.footer.help", "Help")}</span>
        </button>
      </div>
    </div>
  );
}
