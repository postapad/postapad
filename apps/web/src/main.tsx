// Import order matters: tokens and base styles first, then the appearance module (sets <html data-*> before the
// first render), then the app. theme-boot.js has already set the attributes before the bundle runs (no flash).
import "./styles/tokens.css";
import "./styles/ui.css";
import "./appearance/appearance";
import { render } from "preact";
import { t, useLang } from "./i18n";
import { startSettingsEffects } from "./settings";
import { IconButton } from "./icons/IconButton";
import { startPwa } from "./pwa";

startSettingsEffects();
startPwa();

function App() {
  useLang(); // re-render when the language changes
  return (
    <main class="hello">
      <h1>{t("app.hello", "Hello {name}", { name: "Postapad" })}</h1>
      <div class="hello-row">
        <IconButton icon="plus" label="New note" variant="primary" text="New note" />
        <IconButton icon="search" label="Search" title="Search (Ctrl+K)" />
        <IconButton icon="pin" label="Pin" />
        <IconButton icon="label" label="Label" />
        <IconButton icon="archive" label="Archive" />
        <IconButton icon="check" label="Done" />
        <IconButton icon="settings" label="Settings" />
        <IconButton icon="trash" label="Move to trash" variant="danger" />
      </div>
    </main>
  );
}

render(<App />, document.getElementById("app")!);
