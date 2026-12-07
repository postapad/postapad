// Settings > Git backup (docs/GIT-SYNC.md sections 5 and 9). Everything is opt-in: until the user connects, no request
// leaves the page. The token field is a secret field that password managers leave alone and that is cleared after use.
import { useEffect, useRef, useState } from "preact/hooks";
import { isBranchName, isRepoName, isRepoOwner } from "@postapad/git-sync";
import { t, useLang } from "../i18n";
import { subscribeNotes } from "../notes/store";
import { setSettingsDialogOpen } from "../settings/ui";
import { UnresolvedConflicts, requestSyncReport } from "./conflicts";
import { gitBackupAvailable } from "./available";
import { getBackup, useBackupView } from "./backup-store";
import { setGitOriginWanted } from "./origin-flag";
import { needsReloadFor } from "../net/connect-lock";
import { GITHUB_API_ORIGIN } from "../net/github";
import { getPlatform } from "../platform";
import { reloadApp } from "../windows/save-all";
import {
  syncBlockedText,
  errorText,
  lastSyncResult,
  outcomeText,
  timeText,
  visibilityText,
} from "./messages";
import "./git.css";

/** `owner/name`, also accepted as a github.com address. */
export function parseRepoInput(raw: string): { owner: string; name: string } | null {
  const s = raw
    .trim()
    .replace(/^https:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const [owner, name, ...rest] = s.split("/");
  if (rest.length > 0 || !isRepoOwner(owner) || !isRepoName(name)) return null;
  return { owner, name };
}

/** The settings section; absent on a desktop shell without the `github` group (the backup cannot run there). */
export function GitBackupSection() {
  return gitBackupAvailable() ? <GitBackupSectionInner /> : null;
}

/** Before the first connect: the page may not contact GitHub until it has been reloaded once with that allowed. */
function GitReloadNotice() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const go = (): void => {
    setGitOriginWanted(true);
    setBusy(true);
    setFailed(false);
    reloadApp("settings-git").catch(() => {
      setBusy(false);
      setFailed(true);
    });
  };
  return (
    <div class="ai-reload" data-testid="git-reload">
      <p role="status">
        {t(
          "git.reload.needed",
          "Until you connect, this app is kept from talking to GitHub at all. To connect, it needs to reload once. Everything you have open, in every window, is saved automatically before the reload.",
        )}
      </p>
      {failed && (
        <p class="settings-note ai-error" role="alert" data-testid="git-reload-failed">
          {t("app.reload.failed", "A save failed, so the app was not reloaded.")}
        </p>
      )}
      <div class="ai-reload-actions">
        <button
          type="button"
          class="btn btn--sm"
          data-testid="git-reload-button"
          disabled={busy}
          onClick={go}
        >
          {t("git.reload.now", "Reload and allow GitHub")}
        </button>
      </div>
    </div>
  );
}

function GitBackupSectionInner() {
  useLang();
  const view = useBackupView();
  const c = getBackup();
  const repoRef = useRef<HTMLInputElement>(null);
  const branchRef = useRef<HTMLInputElement>(null);
  const tokenRef = useRef<HTMLInputElement>(null);
  const [remember, setRemember] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);

  // The pending count follows the notes while the dialog is open (storage reads only, never the network).
  useEffect(() => {
    if (view.phase !== "connected") return;
    void c.refreshPending();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = subscribeNotes(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void c.refreshPending(), 400);
    });
    return () => {
      clearTimeout(timer);
      off();
    };
  }, [c, view.phase]);

  const connect = async (e: Event) => {
    e.preventDefault();
    const repo = parseRepoInput(repoRef.current?.value ?? "");
    const branch = (branchRef.current?.value ?? "").trim();
    const token = tokenRef.current?.value ?? "";
    const problem =
      repo === null
        ? t("git.error.repo", "Enter the repository as owner/name.")
        : branch !== "" && !isBranchName(branch)
          ? t("git.error.branch", "That is not a valid branch name.")
          : token.trim() === ""
            ? t("git.error.token", "Paste an access token.")
            : null;
    if (repo === null || problem !== null) {
      setFormError(problem);
      return;
    }
    setFormError(null);
    const ok = await c.connect({
      ...repo,
      branch: branch === "" ? null : branch,
      token,
      remember: remember && view.canRemember,
    });
    if (ok) setGitOriginWanted(true);
    if (ok && tokenRef.current) tokenRef.current.value = "";
  };

  const webNeedsReload = getPlatform().desktop === null && needsReloadFor(GITHUB_API_ORIGIN);
  const [, bumpAccess] = useState(0);
  useEffect(() => subscribeNotes(() => bumpAccess((n) => n + 1)), []);
  const blocked = c.syncBlocked();
  const busy = view.busy !== null;
  const error = formError ?? (view.error ? errorText(view.error.code) : null);
  return (
    <section aria-labelledby="settings-git" data-testid="git-backup">
      <h3 id="settings-git">{t("settings.section.git", "Git backup")}</h3>
      <p class="settings-note">
        {t(
          "git.intro",
          "Keep this vault in a GitHub repository. Press Sync to push your changes and pull changes from your other devices. GitHub can read the repository: it is not encrypted. Nothing is sent until you connect.",
        )}
      </p>

      {view.phase === "connected" && view.target ? (
        <div data-testid="git-connected">
          {webNeedsReload && <GitReloadNotice />}
          <p class="git-repo" data-testid="git-repo">
            {t("git.connectedTo", "Connected to {repo} ({branch})", {
              repo: `${view.target.owner}/${view.target.name}`,
              branch: view.target.branch,
            })}
            {view.visibility && (
              <span
                class={`git-visibility git-visibility--${view.visibility}`}
                data-testid="git-visibility"
              >
                {visibilityText(view.visibility)}
              </span>
            )}
          </p>
          {view.connectedAt !== null && (
            <p class="settings-note" data-testid="git-connected-at" data-ms={view.connectedAt}>
              {t("git.connectedAt", "Connected {time}", { time: timeText(view.connectedAt) })}
            </p>
          )}
          {view.sessionOnly && (
            <p class="settings-note">
              {t("git.sessionOnly", "The token is kept only until this window closes.")}
            </p>
          )}
          <p class="settings-note git-pending" data-testid="git-pending">
            {view.pending === null
              ? ""
              : view.pending === 0
                ? t("git.pending.none", "No changes waiting to be pushed.")
                : view.pending === 1
                  ? t("git.pending.one", "1 change not pushed yet.")
                  : t("git.pending.many", "{n} changes not pushed yet.", { n: view.pending })}
          </p>
          <p class="settings-note" data-testid="git-last-sync">
            {view.lastSync
              ? t("git.lastSync", "Last sync: {time}, {result}", {
                  time: timeText(view.lastSync.at),
                  result: lastSyncResult(view.lastSync.outcome),
                })
              : t("git.neverSynced", "Not synced yet.")}
          </p>
          {view.report && (
            <p
              class="settings-note"
              role="status"
              data-testid="git-report"
              data-finished-at={view.report.finishedAt}
            >
              {outcomeText(view.report.outcome, view.report.pulledCount, view.report.pushedCount)}
            </p>
          )}
          {!online && (
            <p class="settings-note" data-testid="git-offline">
              {t(
                "git.offline",
                "You are offline. Sync needs a connection and will fail until it is back.",
              )}
            </p>
          )}
          {error && (
            <p class="git-error" role="alert" data-testid="git-error">
              {error}
            </p>
          )}
          {blocked !== null && (
            <p class="settings-note" data-testid="git-blocked">
              {syncBlockedText(blocked)}
            </p>
          )}
          <h4 class="git-subhead">{t("git.conflicts", "Unresolved conflicts")}</h4>
          <UnresolvedConflicts onOpen={() => setSettingsDialogOpen(false)} />
          <div class="git-actions">
            <button
              type="button"
              class="btn"
              data-testid="git-sync"
              disabled={busy || blocked !== null}
              onClick={() => void c.sync()}
            >
              {view.busy === "syncing" ? t("git.syncing", "Syncing...") : t("git.sync", "Sync")}
            </button>
            {view.report && (
              <button
                type="button"
                class="btn"
                data-testid="git-view-report"
                onClick={() => {
                  setSettingsDialogOpen(false);
                  requestSyncReport();
                }}
              >
                {t("git.viewReport", "View report")}
              </button>
            )}
            <button
              type="button"
              class="btn"
              data-testid="git-disconnect"
              disabled={busy}
              onClick={() =>
                void c.disconnect().then(() => {
                  // The page keeps the permission until the next reload; the next start does not admit GitHub.
                  if (c.getView().phase !== "connected") setGitOriginWanted(false);
                })
              }
            >
              {t("git.disconnect", "Disconnect")}
            </button>
          </div>
        </div>
      ) : webNeedsReload ? (
        <GitReloadNotice />
      ) : (
        <form onSubmit={(e) => void connect(e)} autocomplete="off" data-testid="git-form">
          <div class="settings-row">
            <label for="git-repo-input">{t("git.repo", "Repository (owner/name)")}</label>
            <input
              id="git-repo-input"
              data-testid="git-repo-input"
              ref={repoRef}
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck={false}
              placeholder="owner/name"
            />
          </div>
          <div class="settings-row">
            <label for="git-branch-input">
              {t("git.branch", "Branch (empty: default branch)")}
            </label>
            <input
              id="git-branch-input"
              data-testid="git-branch-input"
              ref={branchRef}
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck={false}
            />
          </div>
          <div class="settings-row">
            <label for="git-token-input">{t("git.token", "Access token")}</label>
            <input
              id="git-token-input"
              data-testid="git-token-input"
              ref={tokenRef}
              class="git-secret"
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck={false}
              data-1p-ignore="true"
              data-lpignore="true"
              data-bwignore="true"
              data-form-type="other"
              aria-describedby="git-token-note"
            />
          </div>
          <p id="git-token-note" class="settings-note">
            {t(
              "git.token.note",
              "Use a fine-grained personal access token for this one repository, with Contents set to read and write, and an expiry date. The repository should be private.",
            )}
          </p>
          <div class="settings-row">
            <label for="git-remember">
              {t("git.dontRemember", "Don't remember the token on this device")}
            </label>
            <input
              id="git-remember"
              data-testid="git-dont-remember"
              type="checkbox"
              checked={!remember || !view.canRemember}
              disabled={!view.canRemember}
              onChange={(e) => setRemember(!e.currentTarget.checked)}
            />
          </div>
          {error && (
            <p class="git-error" role="alert" data-testid="git-error">
              {error}
            </p>
          )}
          <div class="git-actions">
            <button type="submit" class="btn" data-testid="git-connect" disabled={busy}>
              {view.busy === "connecting"
                ? t("git.connecting", "Connecting...")
                : t("git.connect", "Connect")}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
