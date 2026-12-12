import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { getLang, t, useLang } from "../i18n";
import { Icon } from "../icons/Icon";
import {
  applyUpdate,
  checkAll,
  closeUpdateDialog,
  downloadUpdate,
  openUpdateDialog,
} from "./check";
import {
  scheduleText,
  shellModel,
  webBadgeText,
  webModel,
  type Tone,
  type WebAction,
} from "./rows";
import {
  dismissRollback,
  getUpdateActions,
  hasWebUpdate,
  useUpdateState,
  type UpdatePhase,
} from "./state";
import { diffPackages, summarizePackages, type PackageChange } from "./packages";
import "./update.css";

/**
 * "Update available" button in the menubar; absent while there is nothing newer. It only opens the dialog: nothing
 * is downloaded until Download is pressed there.
 */
export function UpdateBadge() {
  useLang();
  const s = useUpdateState();
  const shellAvailable = s.shell?.phase === "available";
  const layerText = webBadgeText(s.webLayer);
  if (!hasWebUpdate(s.phase) && !shellAvailable && !layerText) return null;
  return (
    <button
      type="button"
      class="update-badge"
      data-testid="update-badge"
      onClick={openUpdateDialog}
    >
      {layerText ?? t("update.badge", "Update available")}
    </button>
  );
}

/** Installer row when there is no button: what the last check found, or that none has run yet. */
function shellActionText(phase: UpdatePhase): string {
  switch (phase) {
    case "unsupported":
      return t("update.desktopOff", "Update checks are off in this development build.");
    case "checking":
      return t("update.checking", "Checking for updates…");
    case "current":
      return t("update.shell.none", "Nothing to download");
    default:
      return "—";
  }
}

const Pill = ({ tone, text }: { tone: Tone; text: string }) => (
  <span class={`update-pill update-pill--${tone}`}>
    {tone === "ok" && <Icon name="check" size="sm" />}
    {text}
  </span>
);

function Notes({ children }: { children: ComponentChildren }) {
  return (
    <div class="update-notes" data-testid="update-notes">
      <h3>{t("update.notes", "What is new")}</h3>
      {children}
    </div>
  );
}

const versions = (v: string[]) => v.join(", ");

/** One per-package line: `name 1.2.0 → 1.3.0`, or the name with the version for an added/removed package. */
function packageLine(c: PackageChange): string {
  if (c.from.length === 0)
    return t("update.packages.lineAdded", "{name} {to} (added)", {
      name: c.name,
      to: versions(c.to),
    });
  if (c.to.length === 0)
    return t("update.packages.lineRemoved", "{name} {from} (removed)", {
      name: c.name,
      from: versions(c.from),
    });
  return `${c.name} ${versions(c.from)} → ${versions(c.to)}`;
}

/** Collapsed summary of the npm packages an update adds, upgrades or removes; expands to one line per package. */
function PackageChanges({ current, next }: { current: string[] | null; next: string[] | null }) {
  const diff = diffPackages(current, next);
  if (!diff)
    return (
      <p class="dialog-note" data-testid="update-packages-unknown">
        {t("update.packages.unknown", "Package list not available")}
      </p>
    );
  const n = summarizePackages(diff);
  if (diff.length === 0)
    return (
      <p class="dialog-note" data-testid="update-packages-none">
        {t("update.packages.none", "Package changes: none")}
      </p>
    );
  return (
    <details class="update-packages" data-testid="update-packages">
      <summary data-testid="update-packages-summary">
        {t(
          "update.packages.summary",
          "Package changes: {added} added, {updated} updated, {removed} removed",
          {
            added: n.added,
            updated: n.updated,
            removed: n.removed,
          },
        )}
      </summary>
      <ul>
        {diff.map((c) => (
          <li key={c.name}>{packageLine(c)}</li>
        ))}
      </ul>
    </details>
  );
}

/** Modal with the version state, always the same rows, and the notes in between when something is newer. */
export function UpdateDialog() {
  useLang();
  const s = useUpdateState();
  const ref = useRef<HTMLDialogElement>(null);
  const reloadRef = useRef<HTMLButtonElement>(null);
  /** Download was pressed here: its button turns disabled and then into Reload now, which then takes the focus. */
  const pressedGet = useRef(false);
  const downloadedNow = s.phase === "ready";
  useEffect(() => {
    if (!downloadedNow || !pressedGet.current) return;
    pressedGet.current = false;
    reloadRef.current?.focus();
  }, [downloadedNow]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (s.dialogOpen && !el.open) el.showModal();
    if (!s.dialogOpen && el.open) el.close();
  }, [s.dialogOpen]);

  const lang = getLang();
  const web = webModel(s);
  const shell = s.shell;
  const shellView = shell ? shellModel(shell) : null;
  const layer = shell ? (s.webLayer ?? null) : null;
  const layerState = layer?.state;
  const available = !layer && hasWebUpdate(s.phase);
  const downloaded = s.phase === "ready" || s.phase === "applying";
  const busy = layer
    ? layerState === "checking" || layerState === "downloading" || layerState === "applying"
    : s.phase === "checking" || s.phase === "downloading" || s.phase === "applying";
  const shellBusy = shell?.phase === "checking";
  const actions = getUpdateActions();
  const webButton = (a: WebAction) => {
    const w = actions?.web;
    switch (a) {
      case "download":
        return (
          <button
            type="button"
            class="btn btn--primary"
            data-testid="update-web-download"
            onClick={() => void w?.download()}
          >
            {t("update.download", "Download")}
          </button>
        );
      case "cancel":
        return (
          <button type="button" data-testid="update-web-cancel" onClick={() => void w?.cancel()}>
            {t("dialog.cancel", "Cancel")}
          </button>
        );
      case "reload":
        return (
          <button
            type="button"
            class="btn btn--primary"
            data-testid="update-web-reload"
            onClick={() => void w?.reload()}
          >
            {t("update.reload", "Reload now")}
          </button>
        );
      case "reloadAnyway":
        return (
          <button
            type="button"
            data-testid="update-web-reload-anyway"
            onClick={() => void w?.reloadAnyway()}
          >
            {t("update.desktopWeb.reloadAnyway", "Reload anyway")}
          </button>
        );
      case "retry":
        return (
          <button
            type="button"
            data-testid="update-web-retry"
            onClick={() => void actions?.check()}
          >
            {t("update.desktopWeb.retry", "Retry")}
          </button>
        );
      default:
        return (
          <button type="button" data-testid="update-web-rolledback-ok" onClick={dismissRollback}>
            {t("update.desktopWeb.ok", "OK")}
          </button>
        );
    }
  };
  return (
    <dialog
      ref={ref}
      class="dialog update-dialog"
      data-testid="update-dialog"
      aria-labelledby="update-title"
      onClose={closeUpdateDialog}
    >
      {s.dialogOpen && (
        <div class="dialog-body">
          <h2 id="update-title">{t("update.title", "Update")}</h2>
          {layer && (
            <h3 data-testid="update-web-title">{t("update.desktopWeb.title", "App content")}</h3>
          )}
          {web.banner && (
            <p class="update-line update-line--info" data-testid="update-web-rolledback">
              {web.banner}
            </p>
          )}
          <p class={`update-line update-line--${web.status.tone}`} data-testid="update-status">
            {web.status.tone === "ok" && <Icon name="check" size="sm" />}
            {web.status.text}
          </p>
          <dl class="update-card" data-testid="update-card">
            {web.rows.map((r) => (
              <div class="update-row" data-testid={`update-row-${r.id}`} key={r.id}>
                <dt>{r.label}</dt>
                <dd>
                  {r.id === "status" ? (
                    <Pill {...web.pill} />
                  ) : r.id === "progress" ? (
                    <>
                      <progress
                        class="update-bar"
                        max={100}
                        value={web.percent ?? undefined}
                        aria-label={r.label}
                      />
                      <span class="update-sub" data-testid="update-progress-text">
                        {r.value}
                      </span>
                    </>
                  ) : (
                    <span data-testid={r.id === "current" ? "update-versions" : undefined}>
                      {r.value}
                    </span>
                  )}
                </dd>
              </div>
            ))}
          </dl>
          {layer && web.notes && web.notes.length > 0 && (
            <Notes>
              {web.notes.map((n) => (
                <section key={n.version}>
                  <h4>{n.version}</h4>
                  <p>{lang === "ko" ? n.ko : n.en}</p>
                </section>
              ))}
            </Notes>
          )}
          {available && s.notes.length > 0 && (
            <Notes>
              {s.notes.map((n) => (
                <section key={n.version}>
                  <h4>{n.version}</h4>
                  <p>{lang === "ko" ? n.ko : n.en}</p>
                </section>
              ))}
            </Notes>
          )}
          {available && <PackageChanges current={s.currentPackages} next={s.nextPackages} />}
          {shell && shellView && (
            <section class="update-shell" data-testid="update-shell">
              <h3>{t("update.shell.title", "Desktop app (installer)")}</h3>
              <dl class="update-card">
                {shellView.rows.map((r) => (
                  <div class="update-row" data-testid={`update-shell-${r.id}`} key={r.id}>
                    <dt>{r.label}</dt>
                    <dd>{r.id === "status" ? <Pill {...shellView.pill} /> : r.value}</dd>
                  </div>
                ))}
                <div class="update-row" data-testid="update-shell-action">
                  <dt>{t("update.shell.installer", "Installer")}</dt>
                  <dd>
                    {shell.phase === "available" ? (
                      <button
                        type="button"
                        class="btn btn--primary"
                        data-testid="update-download"
                        onClick={() => void actions?.apply()}
                      >
                        {t("update.downloadInstaller", "Download installer")}
                      </button>
                    ) : shell.phase === "error" ? (
                      <button
                        type="button"
                        data-testid="update-releases"
                        onClick={() => void actions?.apply()}
                      >
                        {t("update.openReleases", "Open releases page")}
                      </button>
                    ) : (
                      <span class="update-sub">{shellActionText(shell.phase)}</span>
                    )}
                  </dd>
                </div>
              </dl>
              {shell.phase === "error" && (
                <p class="update-line update-line--error" data-testid="update-shell-error">
                  {shell.error === "rate-limited"
                    ? shell.resetAt !== undefined
                      ? t(
                          "update.desktopRateLimitedUntil",
                          "GitHub is limiting update checks right now. Try again in a while (after {time}).",
                          { time: new Date(shell.resetAt).toLocaleTimeString() },
                        )
                      : t(
                          "update.desktopRateLimited",
                          "GitHub is limiting update checks right now. Try again in a while.",
                        )
                    : t(
                        "update.desktopError",
                        "Could not check for updates. Check your connection, or look at the releases page.",
                      )}
                </p>
              )}
              {shell.phase === "available" && shell.notes !== "" && (
                <Notes>
                  <p>{shell.notes}</p>
                </Notes>
              )}
              {shell.phase === "available" && (
                <p class="dialog-note">
                  {t(
                    "update.desktopHow",
                    "The release page opens in your browser. Download and run the installer there; your notes stay in your vault folder.",
                  )}
                </p>
              )}
            </section>
          )}
          {available && (
            <p class="dialog-note" data-testid="update-how">
              {downloaded
                ? t(
                    "update.flush",
                    "Your notes are saved first. The page then reloads with the new version.",
                  )
                : t(
                    "update.howDownload",
                    "Nothing is downloaded until you press Download. When it is done, press Reload now: your notes are saved first.",
                  )}
            </p>
          )}
          <div class="update-footer">
            <div class="update-meta" data-testid="update-meta">
              <span data-testid="update-last-checked">
                {s.lastChecked === null
                  ? t("update.lastNever", "Last checked: not yet")
                  : t("update.lastChecked", "Last checked: {time}", {
                      time: new Date(s.lastChecked).toLocaleString(lang),
                    })}
              </span>
              <span>
                {shell
                  ? t(
                      "update.schedule.shell",
                      "The installer is checked only when you press Check for updates, or at start if you turned that on in Settings.",
                    )
                  : scheduleText()}
              </span>
            </div>
            <div class="update-buttons">
              <button
                type="button"
                data-testid="update-check"
                disabled={busy || shellBusy}
                onClick={() => void checkAll()}
              >
                <Icon name="restore" size="sm" /> {t("cmd.help.checkUpdates", "Check for updates")}
              </button>
              {web.actions?.map((a) => webButton(a))}
              {available &&
                (downloaded ? (
                  <button
                    ref={reloadRef}
                    type="button"
                    class="btn btn--primary"
                    data-testid="update-reload"
                    disabled={s.phase === "applying"}
                    onClick={() => void applyUpdate()}
                  >
                    {t("update.reload", "Reload now")}
                  </button>
                ) : (
                  <button
                    type="button"
                    class="btn btn--primary"
                    data-testid="update-get"
                    disabled={s.phase === "downloading"}
                    onClick={() => {
                      pressedGet.current = true;
                      downloadUpdate();
                    }}
                  >
                    {s.phase === "downloading"
                      ? t("update.downloadingButton", "Downloading…")
                      : t("update.download", "Download")}
                  </button>
                ))}
              <button
                type="button"
                autofocus
                data-testid="update-close"
                onClick={closeUpdateDialog}
              >
                {t("dialog.close", "Close")}
              </button>
            </div>
          </div>
        </div>
      )}
    </dialog>
  );
}
