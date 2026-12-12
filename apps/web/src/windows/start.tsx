// Entry of the note window: the note session without the sidebar, the vault lock or the recovery step (the main window
// owns those), the editor commands and shortcuts, and the window itself.
import { render } from "preact";
import { registerBuiltinCommands } from "../commands/builtin";
import { installBackdropClose } from "../commands/backdrop";
import { installShortcutLayer } from "../commands/listener";
import { registerEditorCommands } from "../editor/commands";
import { registerAttachmentCommands } from "../attachments";
import { registerLinkCommands } from "../shell/commands-links";
import { registerPrintCommands } from "../print/commands";
import { startNoteWindowSession } from "../notes/session";
import { startSettingsEffects } from "../settings";
import { startFrameLock } from "../embeds/frame-lock";
import { NoteWindow } from "./NoteWindow";
import { registerNoteWindowCommands } from "./new-note";
import { startRaiseListener } from "./raise";
import { parseNoteWindowSearch } from "./route";
import { t } from "../i18n";
import { reportBooted } from "../desktop/update";
import { getPlatform } from "../platform";
import "./windows.css";

export function startNoteWindow(root: HTMLElement): void {
  startFrameLock();
  startSettingsEffects();
  const target = parseNoteWindowSearch(window.location.search);
  if (!target || !(navigator as { locks?: LockManager }).locks) {
    // Even this state has the title bar, so the window can still be moved and closed.
    render(
      <div class="note-window" data-testid="note-window" data-state="invalid">
        <header class="win-bar" data-testid="win-bar">
          <h1 class="win-title">{t("window.untitled", "Untitled note")}</h1>
          <div class="win-actions">
            <button type="button" class="btn btn--ghost btn--sm" onClick={() => window.close()}>
              {t("window.close", "Close window")}
            </button>
          </div>
        </header>
        <p class="win-status" role="alert" data-testid="win-status">
          {t("window.badLink", "This is not a valid note window address.")}
        </p>
      </div>,
      root,
    );
    return;
  }
  registerBuiltinCommands();
  registerEditorCommands();
  registerAttachmentCommands();
  registerLinkCommands();
  registerPrintCommands(true);
  installShortcutLayer();
  installBackdropClose();
  startRaiseListener();
  registerNoteWindowCommands();
  void startNoteWindowSession().then(
    () => {
      render(<NoteWindow target={target} />, root);
      reportBooted(getPlatform().desktop);
    },
    (err: unknown) => console.warn("the note window could not start", err),
  );
}
