// Draws math (FORMAT.md 6.10) into elements the renderers marked with `data-math` and `data-tex`. KaTeX loads as a
// lazy chunk the first time something needs it, so a note without math never loads it. KaTeX builds DOM nodes (no
// innerHTML) and applies its styles through the CSSOM, which the strict CSP allows. A formula that does not parse is
// drawn as its source with the message as a tooltip; it never blocks the note. DOM only; nothing is fetched.

type Katex = (typeof import("./katex-chunk"))["katex"];

let loader: Promise<Katex> | null = null;
const pending = new Set<Promise<void>>();

/** KaTeX options: no links, no HTML, bounded size and macro expansion. */
const OPTIONS = {
  throwOnError: false,
  trust: false,
  strict: "ignore",
  maxSize: 50,
  maxExpand: 1000,
  output: "htmlAndMathml",
} as const;

function load(): Promise<Katex> {
  loader ??= import("./katex-chunk").then((m) => m.katex);
  return loader;
}

/** Draws the element's `data-tex` into it. `done` runs after the layout may have changed (the editor re-measures). */
export function typesetMath(el: HTMLElement, done?: () => void): void {
  const tex = el.getAttribute("data-tex");
  if (tex === null) return;
  const display = el.getAttribute("data-math") === "display";
  const job = load()
    .then((katex) => {
      katex.render(tex, el, { ...OPTIONS, displayMode: display });
      el.classList.add("math-done");
    })
    .catch(() => {
      // The chunk could not load (offline update gap): the source stays visible.
      el.classList.add("math-failed");
    })
    .finally(() => {
      pending.delete(job);
      done?.();
    });
  pending.add(job);
}

/** Resolves when every formula asked for so far is drawn. */
export async function whenMathReady(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending]);
}

/** Every KaTeX face a page can use, for `document.fonts.load` (printing must not start before they are in). */
const FACES = [
  "400 1em KaTeX_AMS",
  "700 1em KaTeX_Caligraphic",
  "400 1em KaTeX_Caligraphic",
  "700 1em KaTeX_Fraktur",
  "400 1em KaTeX_Fraktur",
  "700 1em KaTeX_Main",
  "italic 700 1em KaTeX_Main",
  "italic 400 1em KaTeX_Main",
  "400 1em KaTeX_Main",
  "italic 700 1em KaTeX_Math",
  "italic 400 1em KaTeX_Math",
  "700 1em KaTeX_SansSerif",
  "italic 400 1em KaTeX_SansSerif",
  "400 1em KaTeX_SansSerif",
  "400 1em KaTeX_Script",
  "400 1em KaTeX_Size1",
  "400 1em KaTeX_Size2",
  "400 1em KaTeX_Size3",
  "400 1em KaTeX_Size4",
  "400 1em KaTeX_Typewriter",
];

/** Loads the math fonts (a no-op without a document or without math on the page). */
export async function loadMathFonts(doc: Document): Promise<void> {
  await whenMathReady();
  if (!doc.querySelector(".katex")) return;
  await Promise.all(FACES.map((f) => doc.fonts.load(f).catch(() => [])));
  await doc.fonts.ready;
}
