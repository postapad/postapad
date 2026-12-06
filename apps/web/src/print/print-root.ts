// The print root: the note (and the notes printed with it) drawn by the read-only renderer into one element that only
// the printer sees. DOM APIs only; nothing is fetched. The print CSS (print.css) hides the rest of the
// app while it exists. It is removed when printing ends.
import { t } from "../i18n";
import "./print.css";
import { renderMarkdown } from "../render/dom";
import type { RenderOptions } from "../render/tree";
import type { PrintSection } from "./build";
import type { PrintOptions } from "./plan";

export const PRINT_ROOT_ID = "postapad-print-root";

/** Draws `sections` into a new print root appended to the page (an older one is removed first). */
export function mountPrintRoot(
  doc: Document,
  sections: readonly PrintSection[],
  opts: PrintOptions,
  render: RenderOptions,
  now: Date = new Date(),
): HTMLElement {
  doc.getElementById(PRINT_ROOT_ID)?.remove();
  const root = doc.createElement("div");
  root.id = PRINT_ROOT_ID;
  root.className = "pr-doc print-root";
  if (opts.date) {
    const d = doc.createElement("p");
    d.className = "print-date";
    d.textContent = t("print.printedOn", "Printed on {date}", {
      date: now.toLocaleDateString(),
    });
    root.appendChild(d);
  }
  sections.forEach((s, i) => {
    const sec = doc.createElement("section");
    sec.className = i === 0 ? "print-note" : "print-note print-appended";
    if (s.pageBreak) sec.classList.add("print-break");
    sec.dataset.noteId = s.id;
    if (s.title !== null) {
      const h = doc.createElement("h1");
      h.className = "print-note-title";
      h.textContent = s.title;
      sec.appendChild(h);
    }
    sec.appendChild(renderMarkdown(doc, s.markdown, render));
    root.appendChild(sec);
  });
  doc.body.appendChild(root);
  return root;
}

/** Removes the print root. */
export function unmountPrintRoot(doc: Document): void {
  doc.getElementById(PRINT_ROOT_ID)?.remove();
}
