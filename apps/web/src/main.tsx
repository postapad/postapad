// Import order matters: tokens and base styles first, then the appearance module (sets <html data-*> before the
// first render), then the app. theme-boot.js has already set the attributes before the bundle runs (no flash).
import "./styles/tokens.css";
import "./styles/ui.css";
import "./appearance/appearance";
import { render } from "preact";
import "./shell/shell.css";
import { registerBuiltinCommands } from "./commands/builtin";
import { registerEditorCommands } from "./editor/commands";
import { installShortcutLayer } from "./commands/listener";
import { registerNoteCommands, startNotes } from "./notes";
import { registerViewCommands } from "./views";
import { registerLabelCommands } from "./labels";
import { registerIoCommands } from "./io";
import { Shell } from "./shell/Shell";
import { startSettingsEffects } from "./settings";
import { startPwa } from "./pwa";

startSettingsEffects();
registerBuiltinCommands();
registerNoteCommands();
registerViewCommands();
registerIoCommands();
void startNotes();
registerEditorCommands();
registerLabelCommands();
installShortcutLayer();
startPwa();

render(<Shell />, document.getElementById("app")!);

// Production builds made for the browser tests (VITE_E2E=1) expose a small hook; normal builds drop it.
if (import.meta.env.VITE_E2E)
  import("./notes/testHook").then(
    (m) => m.installTestHook(),
    () => undefined, // a reload can abort the chunk load
  );
