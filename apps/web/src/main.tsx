import { render } from "preact";
import { t, useLang } from "./i18n";
import { startSettingsEffects } from "./settings";

startSettingsEffects();

function App() {
  useLang(); // re-render when the language changes
  return <h1>{t("app.hello", "Hello {name}", { name: "Postapad" })}</h1>;
}

render(<App />, document.getElementById("app")!);
