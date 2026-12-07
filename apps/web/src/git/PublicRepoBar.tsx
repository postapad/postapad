// The bar at the top of the app while the connected repository is public (docs/GIT-SYNC.md section 9). The x hides it
// until the repository's visibility changes; the choice is stored with the sync state.
import { t, useLang } from "../i18n";
import { gitBackupAvailable } from "./available";
import { getBackup, useBackupView } from "./backup-store";
import "./git.css";

export function PublicRepoBar() {
  return gitBackupAvailable() ? <PublicRepoBarInner /> : null;
}

function PublicRepoBarInner() {
  useLang();
  const view = useBackupView();
  if (!view.publicBar || view.target === null) return null;
  return (
    <div class="public-repo-bar" role="alert" data-testid="public-repo-bar">
      <span>
        {t(
          "git.publicBar",
          "The backup repository {repo} is public. Your notes, titles, attachments and history can be read by anyone.",
          { repo: `${view.target.owner}/${view.target.name}` },
        )}
      </span>
      <button
        type="button"
        class="btn btn--sm"
        data-testid="public-repo-bar-dismiss"
        aria-label={t("git.publicBar.dismiss", "Dismiss warning")}
        onClick={() => void getBackup().dismissBar()}
      >
        {"×"}
      </button>
    </div>
  );
}
