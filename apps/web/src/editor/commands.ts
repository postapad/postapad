// Editor commands in the app command registry: the Format menu, the toolbar, the shortcut help and the command
// palette all run these. Chords are handled inside the editor (typing-keys.ts), so they are displayOnly here.
import { t } from "../i18n";
import { MENU } from "../commands/builtin";
import { registerCommand, registerMenu, registerMenuItems } from "../commands/registry";
import { getSettings, setSettings } from "../settings";
import { getLabelDefs } from "../labels/store";
import type { EditorAdapter, EditorMode } from "./adapter";
import type { FormatKind } from "./formatting";
import { FORMAT_SHORTCUTS } from "./keys";
import { runFormat } from "./typing-keys";
import { registerCodeModeCommands } from "./code-mode-commands";

let active: EditorAdapter | null = null;

/** The editor that commands act on (the pane's editor; later the last focused one). */
export function setActiveEditor(ed: EditorAdapter | null): void {
  active = ed;
  ed?.setLabelDefs(getLabelDefs());
  activeListeners.forEach((fn) => fn());
}
const activeListeners = new Set<() => void>();
/** Called after the active editor changed (created or destroyed). Returns an unsubscribe function. */
export function subscribeActiveEditor(fn: () => void): () => void {
  activeListeners.add(fn);
  return () => void activeListeners.delete(fn);
}
export const getActiveEditor = (): EditorAdapter | null => active;

/** Inner editors of note embeds edited inline (note-embed/inline-editor.ts) in this window. */
const inner = new Set<EditorAdapter>();
/** Register an inner editor; returns the function that removes it. */
export function addInnerEditor(ed: EditorAdapter): () => void {
  inner.add(ed);
  return () => void inner.delete(ed);
}
/**
 * The editor that format commands, the toolbar and undo act on: an inner editor that has the focus (toolbar buttons
 * keep the focus where it is), else the pane's editor.
 */
export function getFormatTarget(): EditorAdapter | null {
  for (const ed of inner) if (ed.hasFocus()) return ed;
  return active;
}

export const FORMAT_MENU = "format";

/** Command id for a format kind. */
export const formatCommandId = (kind: FormatKind): string => `format.${kind}`;

const TITLES: Record<FormatKind, () => string> = {
  bold: () => t("cmd.format.bold", "Bold"),
  italic: () => t("cmd.format.italic", "Italic"),
  strike: () => t("cmd.format.strike", "Strikethrough"),
  code: () => t("cmd.format.code", "Inline code"),
  heading: () => t("cmd.format.heading", "Heading"),
  bullet: () => t("cmd.format.bullet", "Bulleted list"),
  numbered: () => t("cmd.format.numbered", "Numbered list"),
  task: () => t("cmd.format.task", "Checklist"),
  quote: () => t("cmd.format.quote", "Quote"),
  check: () => t("cmd.format.check", "Check or uncheck item"),
  link: () => t("cmd.format.link", "Insert link"),
};

export const formatTitle = (kind: FormatKind): string => TITLES[kind]();

const editable = () => !!active;
/** Format commands apply to Markdown notes only (a code note has none). */
const formattable = () => {
  const ed = getFormatTarget();
  return !!ed && !ed.isCodeMode();
};

/** Switch the editor mode (persisted). Any IME composition is committed first. */
export async function setEditorMode(mode: EditorMode): Promise<void> {
  const ed = active;
  if (ed?.isComposing()) await ed.commitComposition();
  if (getSettings().editorMode !== mode) setSettings({ editorMode: mode });
}

export function registerEditorCommands(): void {
  registerMenu({ id: FORMAT_MENU, title: () => t("menu.format", "Format"), order: 25 });

  for (const kind of Object.keys(TITLES) as FormatKind[]) {
    const shortcut = FORMAT_SHORTCUTS[kind];
    registerCommand({
      id: formatCommandId(kind),
      title: TITLES[kind],
      ...(shortcut ? { shortcut, displayOnly: true } : {}),
      enabled: formattable,
      run: () => {
        const ed = getFormatTarget();
        return ed ? runFormat(ed, kind) : undefined;
      },
    });
  }
  registerMenuItems(FORMAT_MENU, [
    "format.bold",
    "format.italic",
    "format.strike",
    "format.code",
    "format.link",
    "-",
    "format.heading",
    "format.bullet",
    "format.numbered",
    "format.task",
    "format.quote",
    "-",
    "format.check",
  ]);

  registerCodeModeCommands();

  // View menu: Formatted and Full are checkable; turning either off returns to the previous step.
  registerCommand({
    id: "view.formatted",
    title: () => t("cmd.view.formatted", "Formatted view"),
    checked: () => getSettings().editorMode === "formatted",
    run: () => setEditorMode(getSettings().editorMode === "formatted" ? "markdown" : "formatted"),
  });
  registerCommand({
    id: "view.full",
    title: () => t("cmd.view.full", "Rich text view"),
    checked: () => getSettings().editorMode === "full",
    run: () => setEditorMode(getSettings().editorMode === "full" ? "formatted" : "full"),
  });
  registerMenuItems(MENU.view, ["-", "view.formatted", "view.full"]);

  // Replace the shell's disabled Undo/Redo placeholders now that an editor exists.
  registerCommand({
    id: "edit.undo",
    title: () => t("cmd.edit.undo", "Undo"),
    shortcut: "Mod+Z",
    noForward: true, // a plugin frame may not trigger this shortcut
    displayOnly: true,
    enabled: editable,
    run: () => getFormatTarget()?.undo(),
  });
  registerCommand({
    id: "edit.redo",
    title: () => t("cmd.edit.redo", "Redo"),
    shortcut: "Mod+Shift+Z",
    noForward: true, // a plugin frame may not trigger this shortcut
    displayOnly: true,
    enabled: editable,
    run: () => getFormatTarget()?.redo(),
  });
}
