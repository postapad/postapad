import { render } from "preact";
import { greeting } from "@postapad/core";

function App() {
  return <h1>{greeting("Postapad")}</h1>;
}

render(<App />, document.getElementById("app")!);
