// The lazy math chunk: KaTeX and its stylesheet (fonts bundled from ./fonts, served from the app's own origin).
// Only imported through typeset.ts, and only when a note on screen holds math.
import katex from "katex";
import "./katex.css";

export { katex };
