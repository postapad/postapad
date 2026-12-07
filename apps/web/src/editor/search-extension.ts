// Find and replace inside the open note (Ctrl/Cmd+F), in both the Markdown and the Formatted view: CodeMirror's search
// panel at the top of the editor, worded through t(), styled with the app's tokens (search-panel.css) and shielded
// from IME input. Replace edits go through the normal editor transactions, so the frontmatter lock still applies.
import { EditorView, ViewPlugin, keymap } from "@codemirror/view";
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { t } from "../i18n";
import { isComposingKey } from "../ime-key";
import "./search-panel.css";

/** The search keys this app keeps (Mod-g also carries Shift for the previous match). Left out on purpose: Mod-d (select next occurrence; Ctrl+D moves the note to its own window), Mod-Shift-l and Alt-g. */
export const KEPT_SEARCH_KEYS: readonly string[] = ["Mod-f", "Mod-g", "Escape"];

/** The panel's own words in the UI language (CodeMirror looks them up by their English text). */
export function searchPhrases(): Record<string, string> {
  return {
    Find: t("editor.find.find", "Find"),
    Replace: t("editor.find.replace", "Replace"),
    next: t("editor.find.next", "next"),
    previous: t("editor.find.previous", "previous"),
    all: t("editor.find.all", "all"),
    "match case": t("editor.find.matchCase", "match case"),
    "by word": t("editor.find.byWord", "by word"),
    regexp: t("editor.find.regexp", "regexp"),
    replace: t("editor.find.replaceOne", "replace"),
    "replace all": t("editor.find.replaceAll", "replace all"),
    close: t("editor.find.close", "close"),
    "current match": t("editor.find.currentMatch", "current match"),
    "on line": t("editor.find.onLine", "on line"),
  };
}

/**
 * While an IME composes, keys typed in the panel belong to the IME: Enter commits the syllable instead of jumping to
 * the next match, and Esc cancels the composition instead of closing the panel.
 */
const imeShield = ViewPlugin.define((view) => {
  const onKey = (e: KeyboardEvent) => {
    if (isComposingKey(e) && (e.target as Element | null)?.closest(".cm-search"))
      e.stopPropagation();
  };
  view.dom.addEventListener("keydown", onKey, true);
  return { destroy: () => view.dom.removeEventListener("keydown", onKey, true) };
});

/**
 * Safari does not focus a button when it is clicked, so after "replace all" or "next" the keyboard focus falls out of
 * the panel and Esc no longer reaches it. A click on a panel button that left focus outside the panel puts it back in
 * the find field, so Esc keeps closing the panel in every browser.
 */
const keepFocusInPanel = ViewPlugin.define((view) => {
  const onClick = (e: MouseEvent) => {
    const panel = (e.target as Element | null)?.closest<HTMLElement>(".cm-search");
    if (!panel || panel.contains(document.activeElement)) return;
    panel.querySelector<HTMLInputElement>("input[name=search]")?.focus();
  };
  view.dom.addEventListener("click", onClick);
  return { destroy: () => view.dom.removeEventListener("click", onClick) };
});

export function searchExtension(): Extension {
  const kept = searchKeymap.filter((b) => b.key !== undefined && KEPT_SEARCH_KEYS.includes(b.key));
  return [
    search({ top: true }),
    EditorState.phrases.of(searchPhrases()),
    Prec.high(keymap.of(kept)),
    imeShield,
    keepFocusInPanel,
  ];
}

/** Opens the find panel of the note editor on the page and puts the cursor in it (the Edit menu and the palette). */
export function openFindInEditor(): boolean {
  const content = document.querySelector<HTMLElement>(".cm-editor .cm-content");
  const view = content ? EditorView.findFromDOM(content) : null;
  return view ? openSearchPanel(view) : false;
}
