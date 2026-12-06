import { render } from "preact";
import { t, useLang } from "../i18n";
import { useOpening } from "./opening";

/** "Indexing vault… n / N" with a progress bar, while the shell reads many files to open a vault. */
export function OpeningBar() {
  useLang();
  const p = useOpening();
  if (p === null) return null;
  const label = t("desktop.opening", "Indexing vault… {done} / {total}", {
    done: p.done,
    total: p.total,
  });
  return (
    <div class="opening-bar" data-testid="opening-bar">
      <div
        class="opening-track"
        role="progressbar"
        aria-label={t("desktop.opening.label", "Indexing vault")}
        aria-valuemin={0}
        aria-valuemax={p.total}
        aria-valuenow={p.done}
        aria-valuetext={label}
      >
        <div
          class="opening-fill"
          style={{ width: `${Math.min(100, (p.done / p.total) * 100)}%` }}
        />
      </div>
      <p class="opening-text" data-testid="opening-text">
        {label}
      </p>
    </div>
  );
}

/** Mounts the bar once per page, beside the app (also on the vault screen). */
export function mountOpeningBar(): void {
  if (document.getElementById("desktop-opening")) return;
  const el = document.createElement("div");
  el.id = "desktop-opening";
  document.body.appendChild(el);
  render(<OpeningBar />, el);
}
