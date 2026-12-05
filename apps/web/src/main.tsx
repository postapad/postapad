// Import order matters: tokens and base styles first, then the appearance module (sets <html data-*> before the
// first render), then the app. theme-boot.js has already set the attributes before the bundle runs (no flash).
import "./styles/tokens.css";
import "./styles/ui.css";
import "./appearance/appearance";
import { render } from "preact";
import "./shell/shell.css";
import { registerBuiltinCommands } from "./commands/builtin";
import { installShortcutLayer } from "./commands/listener";
import { Shell } from "./shell/Shell";
import { startSettingsEffects } from "./settings";
import { startPwa } from "./pwa";

startSettingsEffects();
registerBuiltinCommands();
installShortcutLayer();
startPwa();

render(<Shell />, document.getElementById("app")!);
