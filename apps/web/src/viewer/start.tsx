// Entry of the viewer window: nothing of the note session starts here (no notes store, no editor, no update flow).
import { render } from "preact";
import { startSettingsEffects } from "../settings";
import { startFrameLock } from "../embeds/frame-lock";
import { Viewer } from "./Viewer";

export function startViewer(root: HTMLElement): void {
  startFrameLock(); // this window never shows a frame
  startSettingsEffects();
  render(<Viewer />, root);
}
