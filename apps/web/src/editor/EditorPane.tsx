// Editor pane: mode switch ("Markdown | Formatted | WYSIWYG"), formatting toolbar and the editor. CodeMirror is loaded
// lazily (its own chunk; still precached for offline use). The editor is bound to the selected stored note
// (binding.ts); the pane shows what the binding reports (read-only reasons, conflicts, save problems).
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { Icon, type IconName } from "../icons/Icon";
import { formatShortcut } from "../commands/keymap";
import { isMac, useCommandState } from "../commands/platform";
import { getSettings, setSettings } from "../settings";
import { isPropertiesVisible, subscribeProperties, toggleProperties } from "../properties/store";
import { NoteBinding, getBindingStatus } from "./binding";
import { EditorBanners } from "./EditorBanners";
import { LinkStrip } from "../embeds/LinkStrip";
import { GroupNotesPanel } from "../notes/GroupNotesPanel";
import { RevisionNotices } from "../revisions";
import { ConflictBar } from "../git/conflicts";
import { BackToBoard } from "../board";
import { Breadcrumb } from "./Breadcrumb";
import { watchToolbarSplit } from "./toolbar-split";
import { LinkTrail } from "./LinkTrail";
import type { EditorAdapter, EditorMode } from "./adapter";
import {
  formatTitle,
  getActiveEditor,
  getFormatTarget,
  setActiveEditor,
  setEditorMode,
} from "./commands";
import { activeFormats, type FormatKind } from "./formatting";
import { FORMAT_SHORTCUTS } from "./keys";
import { runFormat, createTypingKeyHandler } from "./typing-keys";
import { openLink, openLinkInWindow } from "./open-link";
import { registerBeforeReload } from "../update";
import { linkCompleteOptions, resolveLinkState, runInsertLink } from "./links/app-links";
import { setLinkResolver } from "./links/link-resolver";
import { setNoteEmbedDisplay } from "./note-embed/display";
import { setInlineEditFactory, setNoteEmbedEdit } from "./note-embed/inline-edit";
import { mountInlineEditor } from "../note-embed/inline-editor";
import { setNoteEmbedHost } from "./note-embed/host";
import { appNoteEmbedHost } from "../note-embed/app-host";
import { allEntries, canWrite, getNotesState, selectedId, subscribeNotes } from "../notes";
import { linkShortcutSpec } from "../shell/commands-links";
import "./links/links.css";
import { ATTACH_COMMAND, installEditorDrop } from "../attachments";
import { installNoteDrop } from "./links/note-drop";
import { getCommand, isEnabled, runCommand } from "../commands/registry";
import { findCodeLanguage } from "./code-languages";
import { codeModeAvailable, toggleCodeMode } from "./code-mode-commands";
import { DetachButton } from "../windows/DetachButton";
import { SharedWindowsChip } from "../collab/SharedWindowsChip";
import { EditorAiMenu } from "../ai/skills/EditorAiMenu";
import { TitleBar } from "../ai/title/TitleBar";
import "./editor.css";

/** Toolbar buttons: kind and its icon (the accessible name is the command title). */
const TOOLBAR_GROUPS: readonly (readonly (readonly [FormatKind, IconName])[])[] = [
  [
    ["bold", "bold"],
    ["italic", "italic"],
    ["strike", "strike"],
    ["code", "code"],
    ["link", "link"],
  ],
  [
    ["heading", "heading"],
    ["bullet", "bullet"],
    ["numbered", "numbered"],
    ["task", "task"],
    ["quote", "quote"],
  ],
];

/** The name shown in the code note badge: the language, or "plain text" when there is none. */
const codeLanguageName = (id: string | null): string =>
  id === null || id === ""
    ? t("editor.code.plain", "plain text")
    : (findCodeLanguage(id)?.label ?? id);

const editorLabel = () => t("editor.label", "Note text");
const editorPlaceholder = () => t("editor.placeholder", "Start writing…");

/** With no note in the vault there is nothing to edit: a centred card offers to create or import one. */
function useVaultEmpty(): boolean {
  const [, bump] = useState(0);
  useEffect(() => subscribeNotes(() => bump((n) => n + 1)), []);
  return getNotesState().ready && allEntries().length === 0;
}

export function EditorPane() {
  useLang();
  const empty = useVaultEmpty();
  // The editor stays mounted (typing into it still starts a note); while the vault is empty it is only dimmed out.
  return (
    <>
      {empty && <EmptyVault />}
      <EditorSurface hollow={empty} />
    </>
  );
}

function EmptyVault() {
  const writable = canWrite();
  return (
    <div class="editor-empty" data-testid="editor-empty">
      <div class="editor-empty-card">
        <p class="editor-empty-title">{t("editor.empty.title", "No notes yet")}</p>
        <p class="editor-empty-hint">
          {t("editor.empty.hint", "Create a note to start writing, or import Markdown files.")}
        </p>
        <div class="editor-empty-actions">
          <button
            type="button"
            class="btn btn--primary"
            data-testid="stage-empty-new"
            disabled={!writable}
            onClick={() => void runCommand("file.newNote")}
          >
            {t("sidebar.empty.create", "Create a note")}
          </button>
          <button
            type="button"
            class="btn"
            data-testid="stage-empty-import"
            disabled={!writable}
            onClick={() => void runCommand("file.import")}
          >
            {t("sidebar.empty.import", "Import notes")}
          </button>
        </div>
      </div>
    </div>
  );
}

function EditorSurface({ hollow }: { hollow: boolean }) {
  useLang();
  useCommandState();
  const mode = getSettings().editorMode;
  const showFrontmatter = getSettings().showFrontmatter;
  const listIndent = getSettings().listIndent;
  const math = getSettings().mathRendering;
  const embedDisplay = getSettings().noteEmbedDisplay;
  const embedEdit = getSettings().noteEmbedEdit;
  const [, bumpProps] = useState(0);
  useEffect(() => subscribeProperties(() => bumpProps((n) => n + 1)), []);
  const propsShown = isPropertiesVisible();
  const host = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  useEffect(() => (toolbar.current ? watchToolbarSplit(toolbar.current) : undefined), []);
  const [editor, setEditor] = useState<EditorAdapter | null>(null);
  const [failed, setFailed] = useState(false);
  const [pressed, setPressed] = useState<ReadonlySet<FormatKind>>(new Set());
  const [codeNote, setCodeNote] = useState(false);
  const [codeLang, setCodeLang] = useState<string | null>(null);
  const mac = isMac();
  const attachCmd = getCommand(ATTACH_COMMAND);
  const attachEnabled = attachCmd ? isEnabled(attachCmd) : false;

  useEffect(() => {
    let cancelled = false;
    let ed: EditorAdapter | null = null;
    import("./cm-editor")
      .then(({ CmEditor }) => {
        if (cancelled || !host.current) return;
        ed = new CmEditor(host.current, {
          label: editorLabel(),
          placeholder: editorPlaceholder(),
          mode: getSettings().editorMode,
          // Links opened from the editor go on the trail of followed links (the breadcrumb above).
          onOpenLink: (hit) => {
            openLink(hit, { trail: true });
          },
          onOpenLinkInWindow: openLinkInWindow,
          openLinkLabel: () => t("link.open", "Open"),
          isMac,
          linkComplete: linkCompleteOptions,
          onKeyDown: createTypingKeyHandler({
            mac: isMac,
            readOnly: () => getBindingStatus().readOnly !== null,
          }),
        });
        setActiveEditor(ed);
        // Browser-test builds only (VITE_E2E=1): dead code, and no chunk, in a normal build.
        if (import.meta.env.VITE_E2E) {
          const hooked = ed;
          // A reload can abort the chunk load: ignore that rather than raise an unhandled rejection.
          import("./test-hook").then(
            (m) => m.installTestHook(hooked),
            () => undefined,
          );
        }
        setEditor(ed);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (ed && getActiveEditor() === ed) setActiveEditor(null);
      ed?.destroy();
    };
  }, []);

  // Opening another note: the editor content settles in with a short fade and rise (cubical, motion allowed).
  // Purely visual and fire-and-forget; it only reacts to the open note changing, never to typing.
  useEffect(() => {
    let last = selectedId();
    return subscribeNotes(() => {
      const id = selectedId();
      if (id === last) return;
      last = id;
      const el = host.current;
      if (
        !el ||
        id === null ||
        document.documentElement.dataset.style !== "cubical" ||
        matchMedia("(prefers-reduced-motion: reduce)").matches
      )
        return;
      el.animate(
        [
          { opacity: 0.35, transform: "translateY(4px)" },
          { opacity: 1, transform: "none" },
        ],
        { duration: 220, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
      );
    });
  }, []);

  // "Show inline / as links": the editor draws block note embeds as boxes or as one-line links (view only).
  // "Edit inline": boxes become editors of the embedded notes (each saved to its own note).
  useEffect(() => {
    setNoteEmbedDisplay(embedDisplay);
    setNoteEmbedEdit(embedEdit);
    editor?.refresh();
  }, [editor, embedDisplay, embedEdit]);
  useEffect(() => {
    setInlineEditFactory(mountInlineEditor);
    return () => setInlineEditFactory(undefined);
  }, []);

  // Link chips show what each link points at: draw them again when the notes change (never mid-composition).
  useEffect(() => {
    if (!editor) return;
    setLinkResolver(resolveLinkState);
    setNoteEmbedHost(appNoteEmbedHost);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = subscribeNotes(() => {
      clearTimeout(timer);
      timer = setTimeout(() => editor.refresh(), 150);
    });
    editor.refresh();
    return () => {
      off();
      clearTimeout(timer);
      setLinkResolver(undefined);
      setNoteEmbedHost(undefined);
    };
  }, [editor]);

  // Files dropped on the editor become attachments; the embed box draws attachments that are not text as file chips.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const offDrop = installEditorDrop(el);
    const offNoteDrop = installNoteDrop(el, getActiveEditor);
    return () => {
      offDrop();
      offNoteDrop();
    };
  }, []);

  // Bind the editor to the selected note for as long as it lives.
  const [binding, setBinding] = useState<NoteBinding | null>(null);
  useEffect(() => {
    if (!editor) return;
    const b = new NoteBinding(editor);
    setBinding(b);
    const offFlush = registerBeforeReload(() => b.flush());
    return () => {
      offFlush();
      setBinding(null);
      b.dispose();
    };
  }, [editor]);

  // No note open (first run, or the open note went away): the editor shows only its "Start writing" placeholder and
  // is read-only. A click there creates a note and puts the caret in it, so typing goes straight in.
  useEffect(() => {
    const el = host.current;
    if (!el || !editor || hollow) return;
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0 || getBindingStatus().readOnly !== "none-selected" || !canWrite()) return;
      e.preventDefault();
      void runCommand("file.newNote");
    };
    el.addEventListener("mousedown", onDown);
    return () => el.removeEventListener("mousedown", onDown);
  }, [editor, hollow]);

  // Settings -> editor mode; UI language -> label and placeholder.
  useEffect(() => editor?.setMode(mode), [editor, mode]);
  // Formatted view: width per list level (0 = the whitespace as typed). Display only.
  useEffect(
    () => editor?.setListIndent(listIndent === 0 ? null : listIndent),
    [editor, listIndent],
  );
  useEffect(() => editor?.setMath(math), [editor, math]);
  // The frontmatter block is hidden unless the View option shows it (the properties panel edits it).
  useEffect(() => editor?.setPrefixHidden(!showFrontmatter), [editor, showFrontmatter]);
  useEffect(() => {
    editor?.setLabels(editorLabel(), editorPlaceholder());
  });

  // Toolbar pressed state, at most once per frame. A code note has no formats: the buttons are disabled.
  useEffect(() => {
    if (!editor) return;
    let frame = 0;
    const update = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const code = editor.isCodeMode();
        setCodeNote(code);
        setCodeLang(editor.getCodeLanguage());
        setPressed(code ? new Set() : activeFormats(editor.getLineView(), editor.getSelection()));
      });
    };
    const offSel = editor.onSelectionChange(update);
    const offCode = editor.onCodeModeChange(update);
    update();
    return () => {
      offSel();
      offCode();
      if (frame) cancelAnimationFrame(frame);
    };
  }, [editor]);

  const modeButton = (m: EditorMode, label: string) => (
    <button
      type="button"
      class="seg-btn"
      aria-pressed={mode === m}
      data-testid={`mode-${m}`}
      onMouseDown={(e) => e.preventDefault()} // keep focus and selection in the editor
      onClick={() => void setEditorMode(m)}
    >
      {label}
    </button>
  );

  return (
    <div class={hollow ? "editor-wrap editor-wrap--hollow" : "editor-wrap"}>
      <BackToBoard />
      <LinkTrail />
      <EditorBanners binding={binding} />
      <RevisionNotices />
      <TitleBar />
      <ConflictBar />
      <div
        ref={toolbar}
        class="editor-toolbar"
        role="toolbar"
        aria-label={t("editor.toolbar", "Formatting")}
        data-testid="editor-toolbar"
      >
        <div class="seg" role="group" aria-label={t("editor.mode", "Editor mode")}>
          {modeButton("markdown", t("editor.mode.markdown", "Markdown"))}
          {modeButton("formatted", t("editor.mode.formatted", "Formatted"))}
          {modeButton("full", t("editor.mode.full", "Rich text"))}
        </div>
        <div class="editor-toolbar-format" role="presentation">
          {TOOLBAR_GROUPS.map((group) => (
            <div key={group[0]![0]} class="editor-toolbar-group" role="presentation">
              {group.map(([kind, icon]) => {
                const title = formatTitle(kind);
                const sc = FORMAT_SHORTCUTS[kind];
                return (
                  <button
                    key={kind}
                    type="button"
                    class={`btn btn--ghost btn--sm fmt-btn fmt-${kind}`}
                    aria-label={title}
                    title={sc ? `${title} (${formatShortcut(sc, mac)})` : title}
                    aria-pressed={pressed.has(kind)}
                    disabled={!editor || codeNote}
                    data-testid={`fmt-${kind}`}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      // An embedded note edited inline that has the focus is formatted, else this editor.
                      const target = getFormatTarget() ?? editor;
                      if (target) void runFormat(target, kind);
                    }}
                  >
                    <Icon name={icon} />
                  </button>
                );
              })}
            </div>
          ))}
          <div class="editor-toolbar-group" role="presentation">
            <button
              type="button"
              class="btn btn--ghost btn--sm fmt-btn fmt-link"
              aria-label={t("cmd.link.insert", "Link to note")}
              title={`${t("cmd.link.insert", "Link to note")} (${formatShortcut(linkShortcutSpec(), mac)})`}
              disabled={!editor || codeNote}
              data-testid="link-note"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => editor && void runInsertLink(editor)}
            >
              <Icon name="notelink" />
            </button>
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              aria-label={t("cmd.insert.attachFile", "Attach file…")}
              title={t("cmd.insert.attachFile", "Attach file…")}
              disabled={!editor || !attachEnabled}
              data-testid="attach-file"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void runCommand(ATTACH_COMMAND)}
            >
              <Icon name="paperclip" size="sm" />
            </button>
          </div>
        </div>
        <div class="editor-toolbar-end" role="presentation">
          <Breadcrumb />
          <EditorAiMenu />
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            aria-pressed={propsShown}
            data-testid="properties-toggle"
            title={t("cmd.view.toggleProperties", "Show properties")}
            onClick={toggleProperties}
          >
            {t("properties.title", "Properties")}
          </button>
          <SharedWindowsChip />
          {mode !== "markdown" && (
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              aria-pressed={embedDisplay === "inline"}
              aria-label={t("editor.embedDisplay", "Inline notes")}
              data-testid="embed-display-toggle"
              title={
                embedDisplay === "inline"
                  ? t("cmd.view.embedAsLinks", "Show linked notes as links")
                  : t("cmd.view.embedInline", "Show linked notes inline")
              }
              onMouseDown={(e) => e.preventDefault()}
              onClick={() =>
                void setSettings({
                  noteEmbedDisplay: embedDisplay === "inline" ? "link" : "inline",
                })
              }
            >
              <Icon name="inlineNote" size="sm" />
              <span class="sr-only">{t("editor.embedDisplay", "Inline notes")}</span>
            </button>
          )}
          {mode !== "markdown" && embedDisplay === "inline" && (
            <button
              type="button"
              class="btn btn--ghost btn--sm"
              aria-pressed={embedEdit}
              data-testid="embed-edit-toggle"
              title={
                embedEdit
                  ? t("cmd.view.embedEditOff", "Show linked notes read-only")
                  : t("cmd.view.embedEditOn", "Edit linked notes where they are shown")
              }
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void setSettings({ noteEmbedEdit: !embedEdit })}
            >
              {t("editor.embedEdit", "Edit inline")}
            </button>
          )}
          <DetachButton />
        </div>
      </div>
      {codeNote && (
        <div
          class="code-badge"
          data-testid="code-badge"
          title={t(
            "cmd.note.code.desc",
            "Treat the whole note as source code: monospace, no Markdown, no labels or links",
          )}
        >
          <span class="code-badge-text">
            {t("editor.code.badge", "Code note · {language}", {
              language: codeLanguageName(codeLang),
            })}
          </span>
          <button
            type="button"
            class="btn btn--ghost btn--sm"
            data-testid="code-badge-off"
            disabled={!codeModeAvailable()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void toggleCodeMode()}
          >
            {t("editor.code.off", "Turn off")}
          </button>
        </div>
      )}
      <div class="editor-host" ref={host} data-testid="editor" data-mode={mode}>
        {failed && (
          <p class="editor-error" role="alert">
            {t(
              "editor.loadFailed",
              "The editor could not be loaded. Reload the page to try again.",
            )}
          </p>
        )}
      </div>
      <LinkStrip />
      <GroupNotesPanel />
    </div>
  );
}
