// Prints a note: build the sections, draw the print root, open the browser's print dialog, remove the root when
// printing ends. The order is explicit (build, then draw, then print): nothing waits on a timer.
import { appNoteEmbedHost } from "../note-embed/app-host";
import { t } from "../i18n";
import { showToast } from "../shell/toast";
import { loadMathFonts } from "../math/typeset";
import { buildPrintSections } from "./build";
import { mountPrintRoot, unmountPrintRoot } from "./print-root";
import type { PrintOptions } from "./plan";

export async function printNote(id: string, opts: PrintOptions): Promise<void> {
  try {
    const sections = await buildPrintSections(id, opts);
    mountPrintRoot(document, sections, opts, appNoteEmbedHost.renderOptions());
    // Formulas are drawn by a lazy chunk and their fonts load on use: print only once both are in.
    await loadMathFonts(document);
  } catch (err) {
    console.warn("print failed", err);
    showToast(t("print.failed", "The note could not be prepared for printing."), undefined, 4000);
    return;
  }
  const done = (): void => {
    window.removeEventListener("afterprint", done);
    unmountPrintRoot(document);
  };
  window.addEventListener("afterprint", done);
  try {
    window.print();
  } catch (err) {
    console.warn("print is not available", err);
    done();
    showToast(t("print.unavailable", "Printing is not available here."), undefined, 4000);
  }
}
