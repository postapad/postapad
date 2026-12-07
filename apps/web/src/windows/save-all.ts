// Saving everything before the app reloads. This window flushes its own writers (the same ones the update dialog
// waits for), then asks every note window to do the same and waits for each one's answer. There is no time limit: a
// save that is slow is waited for, and one that fails stops the reload so nothing typed is lost.
import { markReopenSettings } from "../settings/reopen";
import { flushAllStrict } from "../update/check";
import { onWindowsMessage, postWindows } from "./channel";
import { openWindowIds, subscribeOpenWindows } from "./registry";

/** A note window's side: save what it holds, then answer the window that asked. */
export function answerSaveAll(token: string, noteId: string): void {
  void flushAllStrict().then(
    () => postWindows({ type: "save-all-reply", token, noteId, ok: true }),
    () => postWindows({ type: "save-all-reply", token, noteId, ok: false }),
  );
}

/** Resolves once this window and every open note window saved; rejects when any save failed. */
export async function saveAllWindows(): Promise<void> {
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const answered = new Set<string>();
  const state = { failed: false };
  let wake: () => void = () => undefined;
  const offMsg = onWindowsMessage((m) => {
    if (m.type !== "save-all-reply" || m.token !== token) return;
    if (!m.ok) state.failed = true;
    answered.add(m.noteId);
    wake();
  });
  const offOpen = subscribeOpenWindows(() => wake()); // a window that closes meanwhile saved on its way out
  try {
    postWindows({ type: "save-all", token });
    await flushAllStrict();
    for (;;) {
      if (state.failed) throw new Error("a note window could not save");
      if (openWindowIds().every((id) => answered.has(id))) return;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  } finally {
    offMsg();
    offOpen();
  }
}

/** Saves every window, then reloads this one (Settings reopens at `reopenSettingsAt` afterwards, when given). Rejects (and does not reload) when a save failed. */
export async function reloadApp(reopenSettingsAt?: string): Promise<void> {
  await saveAllWindows();
  if (reopenSettingsAt !== undefined) markReopenSettings(reopenSettingsAt);
  location.reload();
}
