// Actions that change a note from outside its editor (moving it to the Trash) must not run under another window's
// editor: that window is asked to hand the note over first, with the same request and answer as "Take over editing"
// (windows/edit-lock.ts). When it cannot, nothing is changed; a notice offers Retry and that window is brought to the
// front. A note that no other window edits runs at once.
import { t } from "../i18n";
import { showToast } from "../shell/toast";
import { editLocks } from "../windows/edit-lock-page";

/** Thrown by actions on many notes when a window kept one of them (the notice was shown already). */
export class HandoverRefused extends Error {
  constructor() {
    super("another window keeps editing the note");
    this.name = "HandoverRefused";
  }
}

/**
 * Runs `action` while this window has the notes in `ids` (asking the windows that edit them to hand them over).
 * Returns `{ ok: false }` after showing the notice when one window did not; `retry` is what the notice's button runs.
 */
export async function withNotesHandedOver<T>(
  ids: readonly string[],
  action: () => Promise<T>,
  retry: () => void,
): Promise<{ ok: true; value: T } | { ok: false }> {
  const got = await editLocks().acquire(ids);
  if (!got.ok) {
    showToast(
      t(
        "handover.refused",
        "Another window is editing this note and did not hand it over, so nothing was changed. That window was brought to the front.",
      ),
      { label: t("handover.retry", "Retry"), run: retry },
      12000,
    );
    return { ok: false };
  }
  try {
    return { ok: true, value: await action() };
  } finally {
    got.release();
  }
}
