import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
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
import { levelName } from "../debug/level-names";
import { getLogLevel, setLogLevel } from "../debug/log";
import { LEVELS } from "../debug/log-core";
import { openDebugWindow } from "../debug/commands";
import { turnRemindersOn } from "../reminders";
import { takeReopenSettings } from "./reopen";
import { openAiParams } from "../ai/params/state";
import {
  setSettingsDialogOpen,
  subscribeSettingsCategoryRequest,
  takeRequestedSettingsCategory,
  useSettingsDialogOpen,
} from "./ui";
import { uiScaleAvailable } from "./apply";
import { framesLocked, subscribeFrameLock } from "../embeds/frame-lock";
import { getPlatform } from "../platform";
import { AiSettingsSection } from "../ai/AiSettingsSection";
import "../shell/dialogs-cubical.css";
import { GitBackupSection } from "../git/BackupSection";
import { DevicesSettingsSection, SharingSettingsSection } from "../share/pairing/SharingSettings";
import { PluginsSection } from "../plugins/ui/PluginsSection";
import { SectionBoundary } from "./SectionBoundary";
import { RemoteAccessSection, remoteAccessApi } from "./sections/RemoteAccess";
import { ledgerSupported } from "../revisions/ledger-check";
import { createCompositionTracker } from "../commands/keymap";
import { applySettingsSearch, clearSettingsSearch } from "./search-dom";
import { queryTerms } from "./search";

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

type CatId =
  | "general"
  | "appearance"
  | "lists"
  | "editor"
  | "notes"
  | "history"
  | "links"
  | "ai"
  | "git"
  | "sharing"
  | "remote"
  | "plugins"
  | "advanced";
const NARROW_QUERY = "(max-width: 640px)";
/** The category last shown, kept for the page session only (never persisted). */
let lastCat: CatId = "general";

const isNarrow = (): boolean =>
  typeof matchMedia === "function" && matchMedia(NARROW_QUERY).matches;

const sameHits = (a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
const NO_HITS: ReadonlyMap<string, number> = new Map();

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
  const demo = import.meta.env.VITE_DEMO === "1";
  const cats: { id: CatId; label: string; body: ComponentChildren }[] = [
    {
      id: "general",
      label: t("settings.cat.general", "General"),
      body: (
        <>
          <section aria-labelledby="settings-cat-h-general">
            <h3 id="settings-cat-h-general">{t("settings.cat.general", "General")}</h3>
            <SelectRow
              id="settings-lang"
              label={t("settings.lang", "Interface language")}
              value={lang}
              options={LANGS}
              name={langName}
              onPick={(v) => void setLang(v)}
            />
            <label class="settings-row">
              <span>{t("settings.dashboardOnStart", "Open the dashboard on start")}</span>
              <input
                id="settings-dashboard-start"
                data-testid="settings-dashboard-start"
                type="checkbox"
                checked={s.dashboardOnStart}
                onChange={(e) => void setSettings({ dashboardOnStart: e.currentTarget.checked })}
              />
            </label>
          </section>
          {getPlatform().desktop && (
            <section aria-labelledby="settings-updates">
              <h3 id="settings-updates">{t("settings.section.updates", "Updates")}</h3>
              <label class="settings-row">
                <span>{t("settings.checkUpdatesOnStart", "Check for updates on start")}</span>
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
              </label>
              <p id="settings-check-updates-note" class="settings-note">
                {t(
                  "settings.checkUpdatesOnStart.note",
                  "Asks GitHub for a newer version each time the app starts. When off, nothing is sent until you choose Help > Check for updates. Updates are never downloaded or installed by themselves.",
                )}
              </p>
            </section>
          )}
        </>
      ),
    },
    {
      id: "appearance",
      label: t("settings.section.appearance", "Appearance"),
      body: (
        <section aria-labelledby="settings-cat-h-appearance">
          <h3 id="settings-cat-h-appearance">{t("settings.section.appearance", "Appearance")}</h3>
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
          <label class="settings-row">
            <span>{t("settings.contrast", "High contrast")}</span>
            <input
              id="settings-contrast"
              data-testid="settings-contrast"
              type="checkbox"
              checked={s.highContrast}
              onChange={(e) => void setSettings({ highContrast: e.currentTarget.checked })}
            />
          </label>
          <SelectRow
            id="settings-font"
            label={t("settings.fontSize", "Text size")}
            value={(FONT_SCALE_STEPS as readonly number[]).includes(s.fontScale) ? s.fontScale : 1}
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
      ),
    },
    {
      id: "lists",
      label: t("settings.cat.lists", "Note lists"),
      body: (
        <section aria-labelledby="settings-cat-h-lists">
          <h3 id="settings-cat-h-lists">{t("settings.cat.lists", "Note lists")}</h3>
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
            onPick={(v) => void setSettings({ noteListPanes: { ...s.noteListPanes, right: v } })}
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
              onChange={(e) => void setSettings({ groupOverviewFirst: e.currentTarget.checked })}
            />
          </label>
        </section>
      ),
    },
    {
      id: "editor",
      label: t("settings.cat.editor", "Editor"),
      body: (
        <section aria-labelledby="settings-cat-h-editor">
          <h3 id="settings-cat-h-editor">{t("settings.cat.editor", "Editor")}</h3>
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
          <label class="settings-row">
            <span>{t("settings.resolveStamps", "Record resolve time")}</span>
            <input
              id="settings-stamps"
              data-testid="settings-stamps"
              type="checkbox"
              aria-describedby="settings-stamps-note"
              checked={s.resolveStamps}
              onChange={(e) => void setSettings({ resolveStamps: e.currentTarget.checked })}
            />
          </label>
          <p id="settings-stamps-note" class="settings-note">
            {t(
              "settings.resolveStamps.note",
              "When you check a box or resolve a label, the date and time are written next to it in the note (for example a check mark followed by 2026-12-05T14:02:11+09:00). Unchecking or reopening removes them.",
            )}
          </p>
          <label class="settings-row">
            <span>{t("settings.imagePreview", "Show pictures of attached images in notes")}</span>
            <input
              id="settings-image-preview"
              data-testid="settings-image-preview"
              type="checkbox"
              aria-describedby="settings-image-preview-note"
              checked={s.imagePreview}
              onChange={(e) => void setSettings({ imagePreview: e.currentTarget.checked })}
            />
          </label>
          <p id="settings-image-preview-note" class="settings-note">
            {t(
              "settings.imagePreview.note",
              "An attached image is shown under its file box in the Formatted and Document views. The note text and the saved file do not change.",
            )}
          </p>
          <label class="settings-row">
            <span>{t("settings.math", "Draw formulas written as $...$ as math")}</span>
            <input
              id="settings-math"
              data-testid="settings-math"
              type="checkbox"
              aria-describedby="settings-math-note"
              checked={s.mathRendering}
              onChange={(e) => void setSettings({ mathRendering: e.currentTarget.checked })}
            />
          </label>
          <p id="settings-math-note" class="settings-note">
            {t(
              "settings.math.note",
              "Text between $ signs, or between $$ lines, is drawn as a formula in the Formatted and Document views, in print and in embedded notes. The note text and the saved file do not change.",
            )}
          </p>
        </section>
      ),
    },
    {
      id: "notes",
      label: t("settings.cat.notes", "Notes and windows"),
      body: (
        <section aria-labelledby="settings-cat-h-notes">
          <h3 id="settings-cat-h-notes">{t("settings.cat.notes", "Notes and windows")}</h3>
          <h4 class="settings-subhead">{t("settings.notes.windows", "Windows")}</h4>
          <SelectRow
            id="settings-note-window"
            label={t("settings.noteWindow", "Notes in their own window")}
            value={s.noteWindowMode}
            options={NOTE_WINDOW_MODES}
            name={noteWindowName}
            onPick={(v) => void setSettings({ noteWindowMode: v })}
          />
          <label class="settings-row">
            <span>
              {t("settings.windowsShareNotes", "Edit one note in several windows at once")}
            </span>
            <input
              id="settings-windows-share"
              data-testid="settings-windows-share"
              type="checkbox"
              aria-describedby="settings-windows-share-note"
              checked={s.windowsShareNotes}
              onChange={(e) => void setSettings({ windowsShareNotes: e.currentTarget.checked })}
            />
          </label>
          <p id="settings-windows-share-note" class="settings-note">
            {t(
              "settings.windowsShareNotes.note",
              "On this device. Off: one window edits a note and the others show it read-only until you take it over. On: every window with the note open can edit it, and the changes appear in all of them.",
            )}
          </p>
          <h4 class="settings-subhead">{t("settings.notes.newEmpty", "New and empty notes")}</h4>
          <label class="settings-row">
            <span>{t("settings.discardNew", "Remove new notes you never typed into")}</span>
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
          </label>
          <p id="settings-discard-new-note" class="settings-note">
            {t(
              "settings.discardNew.note",
              "When you create a note in the main window, type nothing and open another note, the empty note is removed instead of piling up as Untitled. Notes opened in their own window, and notes with any text, history, attachments or links to them, are never removed this way. If you only typed spaces or line breaks, the note goes to the trash.",
            )}
          </p>
          <label class="settings-row">
            <span>{t("settings.pruneEmpty", "Move empty notes to the trash on start")}</span>
            <input
              id="settings-prune-empty"
              data-testid="settings-prune-empty"
              type="checkbox"
              aria-describedby="settings-prune-empty-note"
              checked={s.pruneEmptyNotes}
              onChange={(e) => void setSettings({ pruneEmptyNotes: e.currentTarget.checked })}
            />
          </label>
          <p id="settings-prune-empty-note" class="settings-note">
            {t(
              "settings.pruneEmpty.note",
              "When Postapad starts, notes that never had any text, history, attachments or links to them are moved to the trash, and a notice lets you undo it. You can also run Notes > Clean up empty notes at any time.",
            )}
          </p>

          <h4 class="settings-subhead">{t("settings.notes.reminders", "Reminders")}</h4>
          <label class="settings-row">
            <span>{t("settings.reminders", "Remind me of due dates")}</span>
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
          </label>
          <p id="settings-reminders-note" class="settings-note">
            {t(
              "settings.reminders.note",
              "On this device only. A due date with no time reminds at 9:00 that day; a due date with a time reminds at that time. Reminders that came due while Postapad was closed show once when you open it. The browser asks for permission to show notifications when you turn this on.",
            )}
          </p>
          <label class="settings-row settings-row--sub">
            <span>{t("settings.reminderText", "Show the item text in reminders")}</span>
            <input
              id="settings-reminder-text"
              data-testid="settings-reminder-text"
              type="checkbox"
              disabled={!s.reminders}
              checked={s.reminderShowText}
              onChange={(e) => void setSettings({ reminderShowText: e.currentTarget.checked })}
            />
          </label>
          <h4 class="settings-subhead">{t("settings.notes.export", "Export")}</h4>
          <SelectRow
            id="settings-filename"
            label={t("settings.filenameMode", "File names when exporting")}
            value={s.filenameMode}
            options={FILENAME_MODES}
            name={filenameName}
            onPick={(v) => void setSettings({ filenameMode: v })}
          />
        </section>
      ),
    },
    {
      id: "history",
      label: t("settings.cat.history", "History"),
      body: (
        <section aria-labelledby="settings-cat-h-history">
          <h3 id="settings-cat-h-history">{t("settings.cat.history", "History")}</h3>
          <label class="settings-row">
            <span>{t("settings.revisionHistory", "Keep a revision history of every note")}</span>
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
          </label>
          <p id="settings-history-note" class="settings-note">
            {t(
              "settings.revisionHistory.note",
              "Snapshots are saved on this device 5 minutes after the last change. All are kept for 7 days, then one a day for 90 days, then one a week (at most 200 per note); you are told when old ones are removed. Single notes can be turned on in Notes > Note history.",
            )}
          </p>
          {ledgerSupported() && (
            <>
              <label class="settings-row">
                <span>{t("settings.tamperEvidentHistory", "Tamper-evident history")}</span>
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
              </label>
              <p id="settings-ledger-note" class="settings-note">
                {t(
                  "settings.tamperEvidentHistory.note",
                  "Records every snapshot, restore and removal on this device in a chained record, so a later change to the history can be noticed (Notes > Verify history). Snapshots that already exist are recorded when you turn this on. It cannot prove who wrote something, and without a receipt kept outside this device it cannot catch a full rewrite of the record. Turning it off keeps the record.",
                )}
              </p>
            </>
          )}
        </section>
      ),
    },
    {
      id: "links",
      label: t("settings.section.links", "Links and embeds"),
      body: (
        <section aria-labelledby="settings-cat-h-links">
          <h3 id="settings-cat-h-links">{t("settings.section.links", "Links and embeds")}</h3>
          <label class="settings-row">
            <span>{t("settings.linkPreview", "Show link previews")}</span>
            <input
              id="settings-link-preview"
              data-testid="settings-link-preview"
              type="checkbox"
              aria-describedby="settings-link-preview-note"
              checked={s.linkPreview}
              onChange={(e) => void setSettings({ linkPreview: e.currentTarget.checked })}
            />
          </label>
          <p id="settings-link-preview-note" class="settings-note">
            {t(
              "settings.linkPreview.note",
              "Cards under the note show each link's text and site. Nothing is downloaded.",
            )}
          </p>
          <label class="settings-row">
            <span>{t("settings.embeds", "Allow video embeds")}</span>
            <input
              id="settings-embeds"
              data-testid="settings-embeds"
              type="checkbox"
              aria-describedby="settings-embeds-note"
              checked={s.embeds}
              onChange={(e) => void setSettings({ embeds: e.currentTarget.checked })}
            />
          </label>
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
        </section>
      ),
    },
    ...(demo
      ? []
      : [
          { id: "ai" as const, label: t("settings.section.ai", "AI"), body: <AiSettingsSection /> },
          {
            id: "git" as const,
            label: t("settings.section.git", "Git backup"),
            body: <GitBackupSection />,
          },
          {
            id: "sharing" as const,
            label: t("settings.section.sharing", "Sharing"),
            body: (
              <>
                <SharingSettingsSection />
                <DevicesSettingsSection />
              </>
            ),
          },
          {
            id: "remote" as const,
            label: t("settings.section.remote", "Remote access"),
            body: remoteAccessApi() === null ? null : <RemoteAccessSection />,
          },
          {
            id: "plugins" as const,
            label: t("settings.section.plugins", "Plugins"),
            body: (
              <SectionBoundary>
                <PluginsSection />
              </SectionBoundary>
            ),
          },
        ]),
    {
      id: "advanced" as const,
      label: t("settings.cat.advanced", "Advanced"),
      body: (
        <section aria-labelledby="settings-cat-h-advanced">
          <h3 id="settings-cat-h-advanced">{t("settings.cat.advanced", "Advanced")}</h3>
          <SelectRow
            id="settings-debug-level"
            label={t("settings.debugLevel", "Debug log level")}
            value={getLogLevel()}
            options={LEVELS}
            name={levelName}
            onPick={(v) => {
              setLogLevel(v);
              setN((n) => n + 1);
            }}
          />
          <p class="settings-note">
            {t(
              "settings.debugLevel.note",
              "What the debug log records. Info is the default; Trace records every action and interaction. The log stays in memory and is never sent anywhere.",
            )}{" "}
            <button
              type="button"
              class="btn btn--sm"
              data-testid="settings-debug-open"
              onClick={() => void openDebugWindow()}
            >
              {t("settings.debugLevel.open", "Open the debug log")}
            </button>
          </p>
        </section>
      ),
    },
  ];
  const shown = cats.filter((c) => c.body !== null);

  const [cat, setCatState] = useState<CatId>(lastCat);
  const current: CatId = shown.some((c) => c.id === cat) ? cat : "general";
  const setCat = (id: CatId) => {
    lastCat = id;
    setCatState(id);
  };
  const [narrow, setNarrow] = useState(isNarrow);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const mq = matchMedia(NARROW_QUERY);
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  const panelsRef = useRef<HTMLDivElement>(null);
  const tabsRef = useRef<HTMLDivElement>(null);

  // Search: filters every category at once. `query` is the box; `applied` is what the panels show (it follows the
  // box, also during an IME composition: Korean keeps the last syllable composing until the next key).
  const searchRef = useRef<HTMLInputElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const composition = useRef(createCompositionTracker());
  const [query, setQuery] = useState("");
  const [applied, setApplied] = useState("");
  // Matches per category and the query they were counted for (one render behind a new query).
  const [found, setFound] = useState({ q: "", hits: NO_HITS });
  const searching = open && queryTerms(applied).length > 0;
  const hits = found.hits;
  const total = [...hits.values()].reduce((a, b) => a + b, 0);
  const noMatch = searching && found.q !== "" && total === 0;
  const labelKey = shown.map((c) => `${c.id}=${c.label}`).join("\n");
  const clearSearch = () => {
    setQuery("");
    setApplied("");
  };
  /** A category picked from the list. While searching, one with matches scrolls its results into view (and
   * becomes the category shown after the search); one without ends the search and opens. */
  const pickCat = (id: CatId) => {
    if (searching && (hits.get(id) ?? 0) > 0) {
      setCat(id);
      document.getElementById(`settings-panel-${id}`)?.scrollIntoView({ block: "start" });
      return;
    }
    if (query !== "" || applied !== "") clearSearch();
    setCat(id);
  };
  useEffect(() => {
    const el = searchRef.current;
    if (!open || !el) return;
    const start = () => composition.current.start();
    const end = () => {
      composition.current.end();
      setApplied(el.value);
    };
    // Preact binds `onCompositionEnd` under a name the browser never fires; use the real event names.
    el.addEventListener("compositionstart", start);
    el.addEventListener("compositionend", end);
    return () => {
      el.removeEventListener("compositionstart", start);
      el.removeEventListener("compositionend", end);
    };
  }, [open]);
  // Mark what matches before paint; re-apply when a section's content changes (lists load, a section re-renders).
  useLayoutEffect(() => {
    const root = panelsRef.current;
    if (!searching || !root) {
      clearSettingsSearch(root);
      setFound((cur) => (cur.hits === NO_HITS ? cur : { q: "", hits: NO_HITS }));
      return;
    }
    const labels = new Map<string, string>(shown.map((c) => [c.id, c.label]));
    const run = () => {
      const next = applySettingsSearch(root, applied, labels);
      setFound((cur) =>
        cur.q === applied && sameHits(cur.hits, next) ? cur : { q: applied, hits: next },
      );
    };
    run();
    // The status line lives in the same container; its own text changes need no new search.
    const mo = new MutationObserver((records) => {
      const status = statusRef.current;
      if (records.every((r) => status?.contains(r.target))) return;
      run();
    });
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    return () => mo.disconnect();
  }, [searching, applied, labelKey]);
  useEffect(() => {
    if (panelsRef.current) panelsRef.current.scrollTop = 0;
  }, [applied]);
  useEffect(() => {
    if (open) return;
    clearSearch();
    clearSettingsSearch(null);
  }, [open]);
  useEffect(() => () => clearSettingsSearch(null), []);

  // Narrow windows: the tab row scrolls sideways; fade the edge that has more tabs and keep the chosen tab in view.
  const [fade, setFade] = useState<"none" | "start" | "end" | "both">("none");
  useEffect(() => {
    const el = tabsRef.current;
    if (!open || !el) return;
    const update = () => {
      const more = el.scrollWidth - el.clientWidth;
      const start = el.scrollLeft > 1;
      const end = el.scrollLeft < more - 1;
      setFade(start && end ? "both" : start ? "start" : end ? "end" : "none");
    };
    if (narrow) {
      // While searching, the first category with matches; otherwise the chosen one.
      const tab = el.querySelector<HTMLElement>(
        searching ? ".settings-cat:not([data-nomatch])" : '[aria-selected="true"]',
      );
      if (tab) el.scrollLeft = tab.offsetLeft - (el.clientWidth - tab.offsetWidth) / 2;
    }
    update();
    el.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      el.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [open, narrow, current, searching, found]);

  // Something asked for a category (a plugin view's "Open settings"): show it when the dialog opens.
  useEffect(() => {
    if (!open) return;
    const apply = () => {
      const want = takeRequestedSettingsCategory();
      if (want !== null) setCat(want as CatId);
    };
    apply();
    return subscribeSettingsCategoryRequest(apply);
  }, [open]);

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
  }, [open]);
  // A new category starts at the top of the right panel (not while searching: a pick there scrolls to its results).
  useEffect(() => {
    if (panelsRef.current && !searching) panelsRef.current.scrollTop = 0;
  }, [current]);
  // Reopen after a reload: show the category that holds the target, then scroll to it.
  useEffect(() => {
    const el = ref.current;
    const target = scrollTo.current;
    if (!open || !el || target === null) return;
    const hit = el.querySelector(`[data-testid="${target}"], #${target}`);
    if (!hit) {
      scrollTo.current = null;
      return;
    }
    const panelId = hit.closest("[data-cat]")?.getAttribute("data-cat") as CatId | null | undefined;
    if (panelId && panelId !== current) {
      setCat(panelId);
      return;
    }
    scrollTo.current = null;
    requestAnimationFrame(() => hit.scrollIntoView({ block: "start" }));
  }, [open, current]);

  const onTabKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const focusedId = (e.target as HTMLElement).getAttribute("data-cat-id");
    const idx = shown.findIndex((c) => c.id === (searching ? focusedId : current));
    const prev = narrow ? "ArrowLeft" : "ArrowUp";
    const next = narrow ? "ArrowRight" : "ArrowDown";
    let to = -1;
    if (e.key === prev) to = (idx - 1 + shown.length) % shown.length;
    else if (e.key === next) to = (idx + 1) % shown.length;
    else if (e.key === "Home") to = 0;
    else if (e.key === "End") to = shown.length - 1;
    else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      const id = (e.target as HTMLElement).getAttribute("data-cat-id") as CatId | null;
      if (id) pickCat(id);
      return;
    }
    if (to < 0) return;
    e.preventDefault();
    const c = shown[to];
    if (!c) return;
    // While searching the arrows only move the focus; Enter or Space picks.
    if (!searching) setCat(c.id);
    tabsRef.current?.querySelector<HTMLElement>(`[data-cat-id="${c.id}"]`)?.focus();
  };

  return (
    <dialog
      ref={ref}
      class="dialog dialog-long settings-dialog"
      data-testid="settings-dialog"
      aria-labelledby="settings-title"
      onClose={() => setSettingsDialogOpen(false)}
      onKeyDown={(e) => {
        // Esc anywhere in Settings empties a search first (back in the box); with no search it closes as usual.
        if (e.key === "Escape" && query !== "" && !composition.current.shouldIgnore(e)) {
          e.preventDefault();
          e.stopPropagation();
          clearSearch();
          searchRef.current?.focus();
          return;
        }
        // Ctrl+F / Cmd+F in Settings goes to the settings search box.
        if (
          (e.ctrlKey || e.metaKey) &&
          !e.altKey &&
          !e.shiftKey &&
          e.key.toLowerCase() === "f" &&
          !composition.current.shouldIgnore(e)
        ) {
          e.preventDefault();
          searchRef.current?.focus();
          searchRef.current?.select();
        }
      }}
    >
      {open && (
        <div class="dialog-body">
          <h2 id="settings-title" tabIndex={-1} autofocus>
            {t("settings.title", "Settings")}
          </h2>
          <div class="settings-layout" data-searching={searching ? "" : undefined}>
            <div class="settings-side">
              <input
                ref={searchRef}
                type="search"
                class="settings-search"
                data-testid="settings-search"
                aria-label={t("settings.search.label", "Search settings")}
                placeholder={t("settings.search.label", "Search settings")}
                autocomplete="off"
                spellcheck={false}
                value={query}
                onInput={(e) => {
                  const v = e.currentTarget.value;
                  setQuery(v);
                  setApplied(v);
                }}
              />
              <div
                ref={tabsRef}
                class="settings-cats"
                role="tablist"
                aria-orientation={narrow ? "horizontal" : "vertical"}
                data-fade={fade}
                aria-label={t("settings.title", "Settings")}
                onKeyDown={onTabKey}
              >
                {shown.map((c) => {
                  const n = hits.get(c.id) ?? 0;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      role="tab"
                      class="settings-cat"
                      id={`settings-tab-${c.id}`}
                      data-cat-id={c.id}
                      data-testid={`settings-cat-${c.id}`}
                      data-debug-label={`settings-cat-${c.id}`}
                      data-nomatch={searching && n === 0 ? "" : undefined}
                      aria-label={
                        searching
                          ? t("settings.search.tab", "{label}: {n} found", {
                              label: c.label,
                              n: String(n),
                            })
                          : undefined
                      }
                      aria-selected={!searching && c.id === current}
                      aria-controls={`settings-panel-${c.id}`}
                      tabIndex={c.id === current ? 0 : -1}
                      onClick={() => pickCat(c.id)}
                    >
                      {c.label}
                      {searching && n > 0 && (
                        <span class="settings-cat-count" data-testid={`settings-cat-count-${c.id}`}>
                          {n}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
            <div ref={panelsRef} class="dialog-scroll settings-panels">
              <p
                ref={statusRef}
                class={noMatch ? "settings-search-empty" : "sr-only"}
                role="status"
                data-testid="settings-search-status"
              >
                {!searching || found.q === ""
                  ? ""
                  : total === 0
                    ? t("settings.search.none", "No settings match “{q}”.", { q: found.q.trim() })
                    : t("settings.search.count", "Settings found: {n}", { n: String(total) })}
              </p>
              {shown.map((c) => (
                <div
                  key={c.id}
                  class="settings-panel"
                  // While searching, several categories show at once: each is a labelled region, not a tab panel.
                  role={searching ? "region" : "tabpanel"}
                  id={`settings-panel-${c.id}`}
                  data-testid={`settings-panel-${c.id}`}
                  data-cat={c.id}
                  aria-label={searching ? c.label : undefined}
                  aria-labelledby={searching ? undefined : `settings-tab-${c.id}`}
                  hidden={searching ? (hits.get(c.id) ?? 0) === 0 : c.id !== current}
                >
                  {c.body}
                </div>
              ))}
            </div>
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
