// The "Update link texts" confirmation: one dialog listing the notes whose links would change. Nothing is written
// until the user confirms; Cancel (or Escape) leaves every note as it is.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { FormDialog } from "../sidebar/dialogs";
import { showToast } from "../shell/toast";
import { applyLinkTexts, planLinkTexts, setLinkTextOffer, type LinkTextPlan } from "./link-texts";

let shown: LinkTextPlan | null = null;
const listeners = new Set<() => void>();
const setShown = (plan: LinkTextPlan | null): void => {
  shown = plan;
  listeners.forEach((fn) => fn());
};

/** Open the confirmation for `plan`. */
export const openLinkTexts = (plan: LinkTextPlan): void => setShown(plan);

/** Plan and open the confirmation for a note, or say there is nothing to update. */
export async function requestLinkTextUpdate(id: string): Promise<void> {
  const plan = await planLinkTexts(id);
  if (plan && plan.notes.length > 0) openLinkTexts(plan);
  else showToast(t("linktexts.none", "No link texts to update."));
}

/** The rename toast: its button opens the confirmation. */
export function offerLinkTextUpdate(plan: LinkTextPlan): void {
  const n = plan.notes.reduce((sum, x) => sum + x.count, 0);
  showToast(
    t("linktexts.offer", "Renamed. {n} links in other notes still show the old title.", { n }),
    { label: t("linktexts.action", "Update link texts"), run: () => openLinkTexts(plan) },
    10000,
  );
}

/** Wires the rename offer once (the toast above). */
export const installLinkTextOffer = (): void => setLinkTextOffer(offerLinkTextUpdate);

export function LinkTextsDialog() {
  useLang();
  const [, bump] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  const plan = shown;
  const total = plan ? plan.notes.reduce((sum, x) => sum + x.count, 0) : 0;
  const run = async (): Promise<void> => {
    if (!plan || busy) return;
    setBusy(true);
    try {
      const r = await applyLinkTexts(plan);
      showToast(
        r.skipped > 0
          ? t("linktexts.donePartial", "Updated {n} links; {m} notes were left as they are.", {
              n: r.links,
              m: r.skipped,
            })
          : t("linktexts.done", "Updated {n} links.", { n: r.links }),
        undefined,
        4000,
      );
    } catch (err) {
      console.warn("link text update failed", err);
      showToast(t("linktexts.failed", "The link texts could not be updated."), undefined, 4000);
    }
    setBusy(false);
    setShown(null);
  };
  return (
    <FormDialog
      open={plan !== null}
      testid="linktexts-dialog"
      title={t("linktexts.title", "Update link texts")}
      confirm={t("linktexts.confirm", "Update")}
      error={null}
      onCancel={() => setShown(null)}
      onSubmit={() => void run()}
    >
      {plan && (
        <>
          <p class="dialog-note">
            {t(
              "linktexts.note",
              'Change the text of {n} links from the old title to "{title}" in these notes. Other link texts stay as written.',
              { n: total, title: plan.title },
            )}
          </p>
          <ul class="linktexts-list" data-testid="linktexts-list">
            {plan.notes.map((n) => (
              <li key={n.id}>
                {n.title || t("sidebar.untitled", "Untitled")} ({n.count})
              </li>
            ))}
          </ul>
        </>
      )}
    </FormDialog>
  );
}
