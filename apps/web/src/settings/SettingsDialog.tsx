import { useEffect, useRef, useState } from "preact/hooks";
import { LANGS, setLang, t, useLang, type Lang } from "../i18n";
import {
  ACCENT_IDS,
  EDITOR_MODES,
  LIST_INDENTS,
  FILENAME_MODES,
  NOTE_WINDOW_MODES,
  FONT_SCALE_STEPS,
  GROUP_NOTE_SORTS,
  NOTE_LIST_DUAL,
  NOTE_LIST_FIELDS,
  NOTE_ROW_MODES,
  PANE_KINDS,
  type NoteListField,
  type PaneKind,
  NOTE_SORTS,
  type GroupNoteSort,
  THEME_MODES,
  UI_SCALES,
  UI_STYLES,
  type AccentId,
  type EditorModeSetting,
  type FilenameMode,
  type NoteWindowMode,
  type NoteSort,
  type ThemeMode,
  type UiStyle,
} from "@postapad/core";
import { getSettings, setSettings, subscribeSettings } from "./store";
import { turnRemindersOn } from "../reminders";
import { takeReopenSettings } from "./reopen";
import { openAiParams } from "../ai/params/state";
import { setSettingsDialogOpen, useSettingsDialogOpen } from "./ui";
import { uiScaleAvailable } from "./apply";
import { framesLocked, subscribeFrameLock } from "../embeds/frame-lock";
import { getPlatform } from "../platform";
import { AiSettingsSection } from "../ai/AiSettingsSection";
import "../shell/dialogs-cubical.css";
import { GitBackupSection } from "../git/BackupSection";
import { DevicesSettingsSection, SharingSettingsSection } from "../share/pairing/SharingSettings";
import { PluginsSection } from "../plugins/ui/PluginsSection";
import { RemoteAccessSection } from "./sections/RemoteAccess";
import { ledgerSupported } from "../revisions/ledger-check";

const pct = (n: number): string => `${Math.round(n * 100)}%`;

const themeName = (m: ThemeMode): string =>
  m === "system"
    ? t("settings.theme.system", "Follow system")
    : m === "light"
      ? t("settings.theme.light", "Light")
      : t("settings.theme.dark", "Dark");
const uiStyleName = (v: UiStyle): string =>
  v === "cubical" ? t("settings.style.cubical", "Cubical") : t("settings.style.classic", "Classic");
export const accentName = (a: AccentId): string => {
  switch (a) {
    case "blue":
      return t("settings.accent.blue", "Blue");
    case "green":
      return t("settings.accent.green", "Green");
    case "purple":
      return t("settings.accent.purple", "Purple");
    case "orange":
      return t("settings.accent.orange", "Orange");
    case "rose":
      return t("settings.accent.rose", "Rose");
    case "gray":
      return t("settings.accent.gray", "Gray");
    case "mono":
      return t("settings.accent.mono", "Black and white");
  }
};
const langName = (l: Lang): string => (l === "ko" ? "한국어" : "English");
const groupSortName = (v: GroupNoteSort): string =>
  v === "manual"
    ? t("sort.manual", "Manual order (drag notes)")
    : v === "title-asc"
      ? t("sort.title.asc", "Name, A to Z")
      : v === "title-desc"
        ? t("sort.title.desc", "Name, Z to A")
        : v === "modified-desc"
          ? t("sort.modified.desc", "Modified, newest first")
          : v === "modified-asc"
            ? t("sort.modified.asc", "Modified, oldest first")
            : v === "created-desc"
              ? t("sort.created.desc", "Created, newest first")
              : t("sort.created.asc", "Created, oldest first");

const sortName = (v: NoteSort): string =>
  v === "modified"
    ? t("settings.sort.modified", "Last modified")
    : v === "created"
      ? t("settings.sort.created", "Created")
      : v === "due"
        ? t("settings.sort.due", "Due date")
        : t("settings.sort.title", "Title");
const editorName = (v: EditorModeSetting): string =>
  v === "full"
    ? t("settings.editor.full", "Rich text (no Markdown marks)")
    : v === "formatted"
      ? t("settings.editor.formatted", "Formatted (live preview)")
      : t("settings.editor.markdown", "Markdown source");
const noteWindowName = (v: NoteWindowMode): string =>
  v === "reuse"
    ? t("settings.noteWindow.reuse", "Reuse one window")
    : t("settings.noteWindow.several", "Open several windows");
const filenameName = (v: FilenameMode): string => {
  switch (v) {
    case "title":
      return t("settings.filename.title", "Title (Title.md)");
    case "title-id":
      return t("settings.filename.titleId", "Title and id");
    case "date-title":
      return t("settings.filename.dateTitle", "Date and title");
    case "id":
      return t("settings.filename.id", "Id only");
  }
};

interface SelectProps<T extends string | number> {
  id: string;
  label: string;
  value: T;
  options: readonly T[];
  name: (v: T) => string;
  onPick: (v: T) => void;
  disabled?: boolean;
}
const paneName = (k: PaneKind): string =>
  k === "group"
    ? t("settings.pane.group", "Group picker and its notes")
    : k === "all"
      ? t("settings.pane.all", "All notes")
      : k === "recent"
        ? t("settings.pane.recent", "Recent notes")
        : t("settings.pane.pinned", "Pinned notes");

const fieldName = (f: NoteListField): string =>
  f === "group"
    ? t("settings.field.group", "Group")
    : f === "modified"
      ? t("settings.field.modified", "Modified")
      : f === "created"
        ? t("settings.field.created", "Created")
        : t("settings.field.labels", "Labels");

function SelectRow<T extends string | number>(p: SelectProps<T>) {
  return (
    <div class="settings-row">
      <label for={p.id}>{p.label}</label>
      <select
        id={p.id}
        data-testid={p.id}
        value={String(p.value)}
        disabled={p.disabled}
        onChange={(e) => {
          const raw = e.currentTarget.value;
          const hit = p.options.find((o) => String(o) === raw);
          if (hit !== undefined) p.onPick(hit);
        }}
      >
        {p.options.map((o) => (
          <option key={String(o)} value={String(o)}>
            {p.name(o)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Native modal dialog (focus trap, Esc, inert background from the browser). Every control is a native form
 * control, so Tab / arrow keys / Space work without extra code. Changes apply and persist at once. */
export function SettingsDialog() {
  const lang = useLang();
  const [, setN] = useState(0);
  useEffect(() => {
    const offs = [
      subscribeSettings(() => setN((n) => n + 1)),
      subscribeFrameLock(() => setN((n) => n + 1)),
    ];
    setN((n) => n + 1); // a change may have landed between the render and this subscription
    return () => offs.forEach((off) => off());
  }, []);
  const open = useSettingsDialogOpen();
  const ref = useRef<HTMLDialogElement>(null);
  const s = getSettings();

  const scrollTo = useRef<string | null>(null);
  useEffect(() => {
    const target = takeReopenSettings();
    if (target === null) return;
    if (target.startsWith("ai-provider-")) {
      // The reload was asked for by a provider in the AI settings window.
      openAiParams(target.slice("ai-provider-".length), undefined, undefined, true);
      return;
    }
    scrollTo.current = target;
    setSettingsDialogOpen(true);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
      el.scrollTop = 0;
    }
    if (!open && el.open) el.close();
    const target = scrollTo.current;
    if (open && target !== null) {
      scrollTo.current = null;
      requestAnimationFrame(() =>
        el.querySelector(`[data-testid="${target}"]`)?.scrollIntoView({ block: "start" }),
      );
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      class="dialog dialog-long settings-dialog"
      data-testid="settings-dialog"
      aria-labelledby="settings-title"
      onClose={() => setSettingsDialogOpen(false)}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="settings-title" tabIndex={-1} autofocus>
            {t("settings.title", "Settings")}
          </h2>
          <div class="dialog-scroll">
            <section aria-labelledby="settings-appearance">
              <h3 id="settings-appearance">{t("settings.section.appearance", "Appearance")}</h3>
              <SelectRow
                id="settings-theme"
                label={t("settings.theme", "Theme")}
                value={s.theme}
                options={THEME_MODES}
                name={themeName}
                onPick={(v) => void setSettings({ theme: v })}
              />
              <SelectRow
                id="settings-style"
                label={t("settings.style", "Style")}
                value={s.uiStyle}
                options={UI_STYLES}
                name={uiStyleName}
                onPick={(v) =>
                  // Picking Cubical from Classic also switches the accent to black and white once; the accent stays changeable.
                  void setSettings(
                    v === "cubical" && s.uiStyle !== "cubical"
                      ? { uiStyle: v, accent: "mono" }
                      : { uiStyle: v },
                  )
                }
              />
              <SelectRow
                id="settings-accent"
                label={t("settings.accent", "Accent color")}
                value={s.accent}
                options={ACCENT_IDS}
                name={accentName}
                onPick={(v) => void setSettings({ accent: v })}
              />
              <div class="settings-row">
                <label for="settings-contrast">{t("settings.contrast", "High contrast")}</label>
                <input
                  id="settings-contrast"
                  data-testid="settings-contrast"
                  type="checkbox"
                  checked={s.highContrast}
                  onChange={(e) => void setSettings({ highContrast: e.currentTarget.checked })}
                />
              </div>
              <SelectRow
                id="settings-font"
                label={t("settings.fontSize", "Text size")}
                value={
                  (FONT_SCALE_STEPS as readonly number[]).includes(s.fontScale) ? s.fontScale : 1
                }
                options={FONT_SCALE_STEPS}
                name={pct}
                onPick={(v) => void setSettings({ fontScale: v })}
              />
              <SelectRow
                id="settings-zoom"
                label={t("settings.uiScale", "Interface size")}
                value={s.uiScale}
                options={UI_SCALES}
                name={pct}
                disabled={!uiScaleAvailable()}
                onPick={(v) => void setSettings({ uiScale: v })}
              />
            </section>

            <section aria-labelledby="settings-language">
              <h3 id="settings-language">{t("settings.section.language", "Language")}</h3>
              <SelectRow
                id="settings-lang"
                label={t("settings.lang", "Interface language")}
                value={lang}
                options={LANGS}
                name={langName}
                onPick={(v) => void setLang(v)}
              />
            </section>

            <section aria-labelledby="settings-notes">
              <h3 id="settings-notes">{t("settings.section.notes", "Notes")}</h3>
              <SelectRow
                id="settings-sort"
                label={t("settings.noteSort", "Sort notes by")}
                value={s.noteSort}
                options={NOTE_SORTS}
                name={sortName}
                onPick={(v) => void setSettings({ noteSort: v, noteSortReverse: false })}
              />
              <SelectRow
                id="settings-group-sort"
                label={t("settings.groupNoteSort", "Sort notes inside a group")}
                value={s.groupNoteSort}
                options={GROUP_NOTE_SORTS}
                name={groupSortName}
                onPick={(v) => void setSettings({ groupNoteSort: v })}
              />
              <SelectRow
                id="settings-row-mode"
                label={t("settings.noteRowMode", "Note row")}
                value={s.noteRowMode}
                options={NOTE_ROW_MODES}
                name={(v) =>
                  v === "full"
                    ? t("settings.noteRow.full", "Full (dates and group)")
                    : t("settings.noteRow.compact", "Compact")
                }
                onPick={(v) => void setSettings({ noteRowMode: v })}
              />
              <SelectRow
                id="settings-list-dual"
                label={t("settings.noteListDual", "Two note lists in a wide sidebar")}
                value={s.noteListDual}
                options={NOTE_LIST_DUAL}
                name={(v) =>
                  v === "auto"
                    ? t("settings.noteListDual.auto", "When wide enough (560 px)")
                    : t("settings.noteListDual.off", "Never")
                }
                onPick={(v) => void setSettings({ noteListDual: v })}
              />
              <SelectRow
                id="settings-pane-left"
                label={t("settings.paneLeft", "Left list")}
                value={s.noteListPanes.left}
                options={PANE_KINDS}
                name={paneName}
                onPick={(v) => void setSettings({ noteListPanes: { ...s.noteListPanes, left: v } })}
              />
              <SelectRow
                id="settings-pane-right"
                label={t("settings.paneRight", "Right list")}
                value={s.noteListPanes.right}
                options={PANE_KINDS}
                name={paneName}
                onPick={(v) =>
                  void setSettings({ noteListPanes: { ...s.noteListPanes, right: v } })
                }
              />
              <div
                class="settings-row settings-fields"
                role="group"
                aria-labelledby="settings-fields-label"
                data-testid="settings-list-fields"
              >
                <span id="settings-fields-label">
                  {t("settings.noteListFields", "Shown under each note in the lists")}
                </span>
                <div class="settings-field-list">
                  {NOTE_LIST_FIELDS.map((f) => (
                    <label key={f} class="settings-field">
                      <input
                        type="checkbox"
                        data-testid={`settings-field-${f}`}
                        checked={s.noteListFields.includes(f)}
                        onChange={(e) => {
                          const on = e.currentTarget.checked;
                          const next = NOTE_LIST_FIELDS.filter((x) =>
                            x === f ? on : s.noteListFields.includes(x),
                          );
                          void setSettings({ noteListFields: next });
                        }}
                      />{" "}
                      {fieldName(f)}
                    </label>
                  ))}
                </div>
              </div>
              <label class="settings-row">
                <span>{t("settings.groupOverviewFirst", "Show a group's overview first")}</span>
                <input
                  type="checkbox"
                  data-testid="settings-overview-first"
                  checked={s.groupOverviewFirst}
                  onChange={(e) =>
                    void setSettings({ groupOverviewFirst: e.currentTarget.checked })
                  }
                />
              </label>
              <SelectRow
                id="settings-editor"
                label={t("settings.editorMode", "Editor view")}
                value={s.editorMode}
                options={EDITOR_MODES}
                name={editorName}
                onPick={(v) => void setSettings({ editorMode: v })}
              />
              <SelectRow
                id="settings-list-indent"
                label={t("settings.listIndent", "List indent in Formatted view")}
                value={s.listIndent}
                options={LIST_INDENTS}
                name={(v) =>
                  v === 0
                    ? t("settings.listIndent.typed", "As typed")
                    : t("settings.listIndent.em", "{n} characters per level", { n: String(v) })
                }
                onPick={(v) => void setSettings({ listIndent: v })}
              />
              <SelectRow
                id="settings-note-window"
                label={t("settings.noteWindow", "Notes in their own window")}
                value={s.noteWindowMode}
                options={NOTE_WINDOW_MODES}
                name={noteWindowName}
                onPick={(v) => void setSettings({ noteWindowMode: v })}
              />
              <SelectRow
                id="settings-filename"
                label={t("settings.filenameMode", "File names when exporting")}
                value={s.filenameMode}
                options={FILENAME_MODES}
                name={filenameName}
                onPick={(v) => void setSettings({ filenameMode: v })}
              />
              <div class="settings-row">
                <label for="settings-dashboard-start">
                  {t("settings.dashboardOnStart", "Open the dashboard on start")}
                </label>
                <input
                  id="settings-dashboard-start"
                  data-testid="settings-dashboard-start"
                  type="checkbox"
                  checked={s.dashboardOnStart}
                  onChange={(e) => void setSettings({ dashboardOnStart: e.currentTarget.checked })}
                />
              </div>
              <div class="settings-row">
                <label for="settings-windows-share">
                  {t("settings.windowsShareNotes", "Edit one note in several windows at once")}
                </label>
                <input
                  id="settings-windows-share"
                  data-testid="settings-windows-share"
                  type="checkbox"
                  aria-describedby="settings-windows-share-note"
                  checked={s.windowsShareNotes}
                  onChange={(e) => void setSettings({ windowsShareNotes: e.currentTarget.checked })}
                />
              </div>
              <p id="settings-windows-share-note" class="dialog-note settings-note">
                {t(
                  "settings.windowsShareNotes.note",
                  "On this device. Off: one window edits a note and the others show it read-only until you take it over. On: every window with the note open can edit it, and the changes appear in all of them.",
                )}
              </p>
              <div class="settings-row">
                <label for="settings-discard-new">
                  {t("settings.discardNew", "Remove new notes you never typed into")}
                </label>
                <input
                  id="settings-discard-new"
                  data-testid="settings-discard-new"
                  type="checkbox"
                  aria-describedby="settings-discard-new-note"
                  checked={s.discardUntouchedNewNotes}
                  onChange={(e) =>
                    void setSettings({ discardUntouchedNewNotes: e.currentTarget.checked })
                  }
                />
              </div>
              <p id="settings-discard-new-note" class="dialog-note settings-note">
                {t(
                  "settings.discardNew.note",
                  "When you create a note in the main window, type nothing and open another note, the empty note is removed instead of piling up as Untitled. Notes opened in their own window, and notes with any text, history, attachments or links to them, are never removed this way. If you only typed spaces or line breaks, the note goes to the trash.",
                )}
              </p>
              <div class="settings-row">
                <label for="settings-prune-empty">
                  {t("settings.pruneEmpty", "Move empty notes to the trash on start")}
                </label>
                <input
                  id="settings-prune-empty"
                  data-testid="settings-prune-empty"
                  type="checkbox"
                  aria-describedby="settings-prune-empty-note"
                  checked={s.pruneEmptyNotes}
                  onChange={(e) => void setSettings({ pruneEmptyNotes: e.currentTarget.checked })}
                />
              </div>
              <p id="settings-prune-empty-note" class="dialog-note settings-note">
                {t(
                  "settings.pruneEmpty.note",
                  "When Postapad starts, notes that never had any text, history, attachments or links to them are moved to the trash, and a notice lets you undo it. You can also run Notes > Clean up empty notes at any time.",
                )}
              </p>
              <div class="settings-row">
                <label for="settings-reminders">
                  {t("settings.reminders", "Remind me of due dates")}
                </label>
                <input
                  id="settings-reminders"
                  data-testid="settings-reminders"
                  type="checkbox"
                  aria-describedby="settings-reminders-note"
                  checked={s.reminders}
                  onChange={(e) => {
                    const on = e.currentTarget.checked;
                    if (on) void turnRemindersOn();
                    else void setSettings({ reminders: false });
                  }}
                />
              </div>
              <p id="settings-reminders-note" class="dialog-note settings-note">
                {t(
                  "settings.reminders.note",
                  "On this device only. A due date with no time reminds at 9:00 that day; a due date with a time reminds at that time. Reminders that came due while Postapad was closed show once when you open it. The browser asks for permission to show notifications when you turn this on.",
                )}
              </p>
              <div class="settings-row">
                <label for="settings-reminder-text">
                  {t("settings.reminderText", "Show the item text in reminders")}
                </label>
                <input
                  id="settings-reminder-text"
                  data-testid="settings-reminder-text"
                  type="checkbox"
                  disabled={!s.reminders}
                  checked={s.reminderShowText}
                  onChange={(e) => void setSettings({ reminderShowText: e.currentTarget.checked })}
                />
              </div>
              <div class="settings-row">
                <label for="settings-stamps">
                  {t("settings.resolveStamps", "Record resolve time")}
                </label>
                <input
                  id="settings-stamps"
                  data-testid="settings-stamps"
                  type="checkbox"
                  aria-describedby="settings-stamps-note"
                  checked={s.resolveStamps}
                  onChange={(e) => void setSettings({ resolveStamps: e.currentTarget.checked })}
                />
              </div>
              <p id="settings-stamps-note" class="dialog-note settings-note">
                {t(
                  "settings.resolveStamps.note",
                  "When you check a box or resolve a label, the date and time are written next to it in the note (for example a check mark followed by 2026-12-05T14:02:11+09:00). Unchecking or reopening removes them.",
                )}
              </p>
              <div class="settings-row">
                <label for="settings-history">
                  {t("settings.revisionHistory", "Keep a revision history of every note")}
                </label>
                <input
                  id="settings-history"
                  data-testid="settings-history"
                  type="checkbox"
                  aria-describedby="settings-history-note"
                  checked={s.revisionHistory}
                  onChange={(e) =>
                    void setSettings({
                      revisionHistory: e.currentTarget.checked,
                    })
                  }
                />
              </div>
              <p id="settings-history-note" class="dialog-note settings-note">
                {t(
                  "settings.revisionHistory.note",
                  "Snapshots are saved on this device 5 minutes after the last change. All are kept for 7 days, then one a day for 90 days, then one a week (at most 200 per note); you are told when old ones are removed. Single notes can be turned on in Notes > Note history.",
                )}
              </p>
              {ledgerSupported() && (
                <>
                  <div class="settings-row">
                    <label for="settings-ledger">
                      {t("settings.tamperEvidentHistory", "Tamper-evident history")}
                    </label>
                    <input
                      id="settings-ledger"
                      data-testid="settings-ledger"
                      type="checkbox"
                      aria-describedby="settings-ledger-note"
                      checked={s.tamperEvidentHistory}
                      onChange={(e) =>
                        void setSettings({ tamperEvidentHistory: e.currentTarget.checked })
                      }
                    />
                  </div>
                  <p id="settings-ledger-note" class="dialog-note settings-note">
                    {t(
                      "settings.tamperEvidentHistory.note",
                      "Records every snapshot, restore and removal on this device in a chained record, so a later change to the history can be noticed (Notes > Verify history). Snapshots that already exist are recorded when you turn this on. It cannot prove who wrote something, and without a receipt kept outside this device it cannot catch a full rewrite of the record. Turning it off keeps the record.",
                    )}
                  </p>
                </>
              )}
            </section>

            <section aria-labelledby="settings-links">
              <h3 id="settings-links">{t("settings.section.links", "Links and embeds")}</h3>
              <div class="settings-row">
                <label for="settings-link-preview">
                  {t("settings.linkPreview", "Show link previews")}
                </label>
                <input
                  id="settings-link-preview"
                  data-testid="settings-link-preview"
                  type="checkbox"
                  aria-describedby="settings-link-preview-note"
                  checked={s.linkPreview}
                  onChange={(e) => void setSettings({ linkPreview: e.currentTarget.checked })}
                />
              </div>
              <p id="settings-link-preview-note" class="settings-note">
                {t(
                  "settings.linkPreview.note",
                  "Cards under the note show each link's text and site. Nothing is downloaded.",
                )}
              </p>
              <div class="settings-row">
                <label for="settings-embeds">{t("settings.embeds", "Allow video embeds")}</label>
                <input
                  id="settings-embeds"
                  data-testid="settings-embeds"
                  type="checkbox"
                  aria-describedby="settings-embeds-note"
                  checked={s.embeds}
                  onChange={(e) => void setSettings({ embeds: e.currentTarget.checked })}
                />
              </div>
              <p id="settings-embeds-note" class="settings-note">
                {t(
                  "settings.embeds.note",
                  "YouTube and Vimeo links get a player that loads only when you click it. Loading one connects to that site.",
                )}
              </p>
              {s.embeds && framesLocked() && (
                <p class="settings-note" role="status" data-testid="settings-embeds-reload">
                  {t("settings.embeds.reload", "Reload the app to load videos.")}{" "}
                  <button type="button" class="btn btn--sm" onClick={() => location.reload()}>
                    {t("embeds.reload", "Reload")}
                  </button>
                </p>
              )}
              <div class="settings-row">
                <label for="settings-image-preview">
                  {t("settings.imagePreview", "Show pictures of attached images in notes")}
                </label>
                <input
                  id="settings-image-preview"
                  data-testid="settings-image-preview"
                  type="checkbox"
                  aria-describedby="settings-image-preview-note"
                  checked={s.imagePreview}
                  onChange={(e) => void setSettings({ imagePreview: e.currentTarget.checked })}
                />
              </div>
              <p id="settings-image-preview-note" class="settings-note">
                {t(
                  "settings.imagePreview.note",
                  "An attached image is shown under its file box in the Formatted and Document views. The note text and the saved file do not change.",
                )}
              </p>
              <div class="settings-row">
                <label for="settings-math">
                  {t("settings.math", "Draw formulas written as $...$ as math")}
                </label>
                <input
                  id="settings-math"
                  data-testid="settings-math"
                  type="checkbox"
                  aria-describedby="settings-math-note"
                  checked={s.mathRendering}
                  onChange={(e) => void setSettings({ mathRendering: e.currentTarget.checked })}
                />
              </div>
              <p id="settings-math-note" class="settings-note">
                {t(
                  "settings.math.note",
                  "Text between $ signs, or between $$ lines, is drawn as a formula in the Formatted and Document views, in print and in embedded notes. The note text and the saved file do not change.",
                )}
              </p>
            </section>

            {import.meta.env.VITE_DEMO !== "1" && <AiSettingsSection />}

            {import.meta.env.VITE_DEMO !== "1" && <GitBackupSection />}

            {import.meta.env.VITE_DEMO !== "1" && <SharingSettingsSection />}

            {import.meta.env.VITE_DEMO !== "1" && <DevicesSettingsSection />}

            {import.meta.env.VITE_DEMO !== "1" && <RemoteAccessSection />}

            {import.meta.env.VITE_DEMO !== "1" && <PluginsSection />}

            {getPlatform().desktop && (
              <section aria-labelledby="settings-updates">
                <h3 id="settings-updates">{t("settings.section.updates", "Updates")}</h3>
                <div class="settings-row">
                  <label for="settings-check-updates">
                    {t("settings.checkUpdatesOnStart", "Check for updates on start")}
                  </label>
                  <input
                    id="settings-check-updates"
                    data-testid="settings-check-updates"
                    type="checkbox"
                    aria-describedby="settings-check-updates-note"
                    checked={s.checkUpdatesOnStart}
                    onChange={(e) =>
                      void setSettings({ checkUpdatesOnStart: e.currentTarget.checked })
                    }
                  />
                </div>
                <p id="settings-check-updates-note" class="settings-note">
                  {t(
                    "settings.checkUpdatesOnStart.note",
                    "Asks GitHub for a newer version each time the app starts. When off, nothing is sent until you choose Help > Check for updates. Updates are never downloaded or installed by themselves.",
                  )}
                </p>
              </section>
            )}
          </div>
          <div class="dialog-actions">
            <button type="button" class="btn" onClick={() => setSettingsDialogOpen(false)}>
              {t("dialog.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
