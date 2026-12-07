// User-facing texts of the git backup. The engine's own messages are English and stay out of the UI; the page maps the
// error code and the outcome to its own strings.
import { maskGithubTokens, type GitSyncErrorCode, LastSync, SyncOutcome } from "@postapad/git-sync";
import { t } from "../i18n";
import { needsReloadFor } from "../net/connect-lock";
import { GITHUB_API_ORIGIN } from "../net/github";
import { getPlatform } from "../platform";

export function errorText(code: GitSyncErrorCode): string {
  switch (code) {
    case "signed-out":
      return t("git.error.signedOut", "Not connected to GitHub.");
    case "unauthorized":
      return t(
        "git.error.unauthorized",
        "GitHub did not accept the token. It may be wrong or expired.",
      );
    case "forbidden":
      return t(
        "git.error.forbidden",
        "The token cannot write to this repository. It needs Contents: read and write.",
      );
    case "not-found":
      return t(
        "git.error.notFound",
        "GitHub cannot find this repository or branch with this token.",
      );
    case "rate-limited":
      return t("git.error.rateLimited", "GitHub asked to slow down. Try again in a few minutes.");
    case "remote-moved":
      return t("git.error.remoteMoved", "The repository kept changing while syncing. Try again.");
    case "too-large":
      return t("git.error.tooLarge", "A file is too large for GitHub.");
    case "network":
      // A window opened before the first connect still runs with the old lock: GitHub is blocked there until a reload.
      if (getPlatform().desktop === null && needsReloadFor(GITHUB_API_ORIGIN)) {
        return t(
          "git.error.reloadNeeded",
          "This window was opened before GitHub was allowed. Reload the app, then try again.",
        );
      }
      return t("git.error.network", "Could not reach GitHub. Check the connection and try again.");
    case "timeout":
      return t("git.error.timeout", "GitHub took too long to answer. Try again.");
    case "server":
      return t("git.error.server", "GitHub had a problem. Try again later.");
    case "invalid-response":
      return t("git.error.invalidResponse", "GitHub sent an answer the app cannot use.");
    case "storage":
      return t("git.error.storage", "Could not read or write the notes on this device.");
    case "locked":
      return t("git.error.locked", "Syncing in another window. Wait for it to finish.");
    case "cancelled":
      return t("git.error.cancelled", "Sync was cancelled.");
    case "branch-missing":
      return t(
        "git.error.branchMissing",
        "The branch this backup used is gone from GitHub (renamed, deleted, or the repository was recreated). Nothing was changed on this device or on GitHub. To keep backing up, disconnect and connect again.",
      );
    case "history-rewritten":
      return t(
        "git.error.historyRewritten",
        "The repository's history was replaced on GitHub, so it no longer matches this backup. Nothing was changed on this device or on GitHub. To keep backing up, disconnect and connect again.",
      );
    case "blocked":
      return t("git.error.blocked", "The app refused this request.");
  }
}

export function outcomeText(outcome: SyncOutcome, pulled: number, pushed: number): string {
  switch (outcome) {
    case "up-to-date":
      return t("git.outcome.upToDate", "Already up to date.");
    case "synced":
      return t("git.outcome.synced", "Synced: {pulled} pulled, {pushed} pushed.", {
        pulled,
        pushed,
      });
    case "remote-moved":
      return errorText("remote-moved");
    case "locked":
      return errorText("locked");
    case "cancelled":
      return errorText("cancelled");
    case "failed":
      return t("git.outcome.failed", "Sync failed.");
  }
}

export function lastSyncResult(r: LastSync["outcome"]): string {
  return r === "ok"
    ? t("git.last.ok", "done")
    : r === "conflicts"
      ? t("git.last.conflicts", "done, with conflicts kept as Conflict: notes")
      : t("git.last.failed", "failed");
}

export const visibilityText = (v: "public" | "private" | "internal"): string =>
  v === "public"
    ? t("git.visibility.public", "public")
    : v === "internal"
      ? t("git.visibility.internal", "internal")
      : t("git.visibility.private", "private");

export const timeText = (ms: number): string => new Date(ms).toLocaleString();

/** An error as text for the console: GitHub tokens masked, nothing else attached (no stack, no request). */
export const maskedError = (err: unknown): string =>
  maskGithubTokens(err instanceof Error ? `${err.name}: ${err.message}` : String(err));

export function syncBlockedText(reason: "read-only" | "no-locks"): string {
  return reason === "read-only"
    ? t(
        "git.blocked.readOnly",
        "This window cannot change notes (another window has them open). Sync from that window.",
      )
    : t(
        "git.blocked.noLocks",
        "This browser cannot keep two windows from syncing at once, so Sync is off.",
      );
}
