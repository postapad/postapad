// The profile chip in the app bar: colour dot and name, always visible. Opens the profile menu (also the "Switch profile" command).
import { activeProfiles } from "@postapad/core";
import { useEffect, useRef, useState } from "preact/hooks";
import { setConnectOpen, vaultLabel } from "../collab/ConnectVault";
import { useRemoteStatus } from "../collab/remote-status";
import { leaveRemoteVault, switchToRemoteVault } from "../collab/remote-switch";
import { listRemoteVaults, subscribeRemoteVaults } from "../storage/remote-vaults";
import { t, useLang } from "../i18n";
import { activeProfileId } from "./active";
import { PROFILE_MANAGE, PROFILE_NEW, openProfileInNewWindow, switchProfile } from "./commands";
import { onOpenMenuRequest, setManageOpen } from "./ui";
import { currentProfile, profileLabel, useRegistry } from "./view";
import "./profiles.css";

/** `answersShortcut` false: a second chip (the dashboard header) that must not take over the menu request. */
export function ProfileChip({ answersShortcut = true }: { answersShortcut?: boolean } = {}) {
  useLang();
  const r = useRegistry();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const cur = currentProfile(r);
  const remote = useRemoteStatus();
  const [vaults, setVaults] = useState(listRemoteVaults());
  useEffect(() => subscribeRemoteVaults(() => setVaults(listRemoteVaults())), []);
  const onRemote = remote.active;

  useEffect(() => {
    if (!answersShortcut) return;
    onOpenMenuRequest(() => {
      setOpen(true);
      focusItem("active");
    });
    return () => onOpenMenuRequest(null);
  }, [answersShortcut]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onBlur = () => setOpen(false);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open]);

  const items = (): HTMLElement[] => [
    ...(root.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []),
  ];
  function focusItem(which: "first" | "active" | "last"): void {
    queueMicrotask(() => {
      const list = items();
      const el =
        which === "first"
          ? list[0]
          : which === "last"
            ? list[list.length - 1]
            : (list.find((e) => e.getAttribute("aria-checked") === "true") ?? list[0]);
      el?.focus();
    });
  }
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const list = items();
    const at = list.indexOf(e.target as HTMLElement);
    if (e.key === "ArrowDown") list[(at + 1) % list.length]?.focus();
    else if (e.key === "ArrowUp") list[(at - 1 + list.length) % list.length]?.focus();
    else if (e.key === "Home") list[0]?.focus();
    else if (e.key === "End") list[list.length - 1]?.focus();
    else if (e.key === "Escape") close(true);
    else if (e.key === "Tab") setOpen(false);
    else return;
    e.preventDefault();
  };
  const choose = (fn: () => void) => {
    close(false);
    fn();
  };

  const shown = onRemote && remote.vault ? remote.vault : profileLabel(cur);
  const label = t("profile.chipLabel", "Profile: {name}", { name: shown });
  return (
    <div class="profile-chip-wrap" ref={root}>
      <button
        ref={button}
        type="button"
        class="btn btn--ghost btn--sm profile-chip"
        data-testid="profile-chip"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={() => {
          setOpen(!open);
          if (!open) focusItem("active");
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            setOpen(true);
            focusItem(e.key === "ArrowDown" ? "first" : "last");
            e.preventDefault();
          }
        }}
      >
        <span class="profile-dot" data-pcolor={cur.color} aria-hidden="true" />
        <span class="profile-chip-name" data-testid="profile-chip-name">
          {shown}
        </span>
      </button>
      {open && (
        <div
          role="menu"
          class="menu-pop profile-menu"
          aria-label={t("profile.menu", "Profile menu")}
          data-testid="profile-menu"
          onKeyDown={onKeyDown}
        >
          {activeProfiles(r).map((p) => (
            <div class="profile-row" key={p.id}>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={!onRemote && p.id === activeProfileId()}
                class="menu-item profile-row-main"
                data-testid={`profile-item-${p.id}`}
                tabIndex={-1}
                onClick={() =>
                  choose(
                    () =>
                      void (onRemote && p.id === activeProfileId()
                        ? leaveRemoteVault()
                        : switchProfile(p.id)),
                  )
                }
              >
                <span class="menu-check" aria-hidden="true">
                  {!onRemote && p.id === activeProfileId() ? "✓" : ""}
                </span>
                <span class="menu-label">
                  <span class="profile-dot" data-pcolor={p.color} aria-hidden="true" />
                  {profileLabel(p)}
                </span>
              </button>
              {p.id !== activeProfileId() && (
                <button
                  type="button"
                  role="menuitem"
                  class="menu-item profile-row-window"
                  data-testid={`profile-window-${p.id}`}
                  tabIndex={-1}
                  title={t("profile.openWindowNamed", "Open {name} in new window", {
                    name: profileLabel(p),
                  })}
                  aria-label={t("profile.openWindowNamed", "Open {name} in new window", {
                    name: profileLabel(p),
                  })}
                  onClick={() => choose(() => openProfileInNewWindow(p.id))}
                >
                  {t("profile.openWindow", "New window")}
                </button>
              )}
            </div>
          ))}
          {vaults.length > 0 && <div role="separator" class="menu-sep" />}
          {vaults.map((v, i) => {
            const here = onRemote && remote.url === v.url && remote.vault === v.vault;
            return (
              <button
                key={`${v.url}|${v.vault}`}
                type="button"
                role="menuitemradio"
                aria-checked={here}
                class="menu-item"
                data-testid={`remote-item-${String(i)}`}
                tabIndex={-1}
                onClick={() => choose(() => void (here ? undefined : switchToRemoteVault(v)))}
              >
                <span class="menu-check" aria-hidden="true">
                  {here ? "✓" : ""}
                </span>
                <span class="menu-label">{vaultLabel(v)}</span>
              </button>
            );
          })}
          <div role="separator" class="menu-sep" />
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid="cmd-remote-connect"
            tabIndex={-1}
            onClick={() => choose(() => setConnectOpen(true))}
          >
            <span class="menu-check" aria-hidden="true" />
            <span class="menu-label">{t("remote.menu.connect", "Connect to vault…")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid={`cmd-${PROFILE_NEW}`}
            tabIndex={-1}
            onClick={() => choose(() => setManageOpen(true))}
          >
            <span class="menu-check" aria-hidden="true" />
            <span class="menu-label">{t("profile.new", "New profile…")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            class="menu-item"
            data-testid={`cmd-${PROFILE_MANAGE}`}
            tabIndex={-1}
            onClick={() => choose(() => setManageOpen(true))}
          >
            <span class="menu-check" aria-hidden="true" />
            <span class="menu-label">{t("profile.manage", "Manage profiles…")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
