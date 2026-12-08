// Pickers for the "Import from" menu, the preview the user confirms before anything is stored, and the report
// shown after an import or export. Imported text is only ever set as text (never HTML).
import { useEffect, useRef, useState } from "preact/hooks";
import type { LossKind, SkipReason } from "@postapad/core";
import { t } from "../i18n";
import {
  beginInteropImport,
  cancelPreview,
  closeReport,
  confirmImport,
  undoImport,
  updatePreview,
  type ImportPreview,
  type InteropReport,
} from "./interop";
import { acceptForPlugin, runPluginImport } from "./plugin-interop";
import { acceptFor, type ImportChoice } from "./sourceFiles";
import { registerInteropPicker, registerPluginPicker, useIoState, type IoState } from "./state";
import type { ImporterInfo } from "../plugins/loader";

const appName = (app: string): string => {
  switch (app) {
    case "obsidian":
      return t("io.app.obsidian", "Obsidian");
    case "notion":
      return t("io.app.notion", "Notion");
    case "enex":
      return t("io.app.enex", "Evernote");
    case "keep":
      return t("io.app.keep", "Google Keep");
    case "flagmark":
      return t("io.app.flagmark", "Flagmark");
    default:
      return t("io.app.markdown", "Markdown");
  }
};

/** What each code in the report means, in words. The converters only count; the words are the app's. */
export function lossText(kind: LossKind): string {
  switch (kind) {
    case "formatting-dropped":
      return t("io.loss.formatting-dropped", "Fonts, colors and highlights left out");
    case "unknown-element":
      return t("io.loss.unknown-element", "Unsupported elements left out (their text is kept)");
    case "table-flattened":
      return t("io.loss.table-flattened", "Tables written as plain lines");
    case "encrypted-section":
      return t("io.loss.encrypted-section", "Encrypted sections kept as attachments");
    case "evernote-link":
      return t("io.loss.evernote-link", "Evernote note links kept as plain links");
    case "application-data":
      return t("io.loss.application-data", "App-specific data not kept");
    case "missing-attachment":
      return t("io.loss.missing-attachment", "References to files that are not in the export");
    case "unreferenced-attachment":
      return t(
        "io.loss.unreferenced-attachment",
        'Files no note used, put in an "Other files" note',
      );
    case "attachment-duplicated":
      return t("io.loss.attachment-duplicated", "Files used by several notes, copied to each");
    case "embed-rewritten":
      return t("io.loss.embed-rewritten", "Embeds that lost their size or folder part");
    case "image-link-kept":
      return t(
        "io.loss.image-link-kept",
        "Images inside a line kept as links (the file is attached)",
      );
    case "invalid-date":
      return t("io.loss.invalid-date", "Dates that could not be read, kept as written");
    case "notion-relation-as-text":
      return t("io.loss.notion-relation-as-text", "Notion relations kept as text");
    case "notion-link-unresolved":
      return t("io.loss.notion-link-unresolved", "Links to pages that are not in the export");
    case "metadata-in-report":
      return t("io.loss.metadata-in-report", "Properties listed only in the report");
    case "labels-as-text":
      return t("io.loss.labels-as-text", "Labels written as plain text");
    case "dates-as-text":
      return t("io.loss.dates-as-text", "Dates written as plain text");
    case "note-links-as-text":
      return t("io.loss.note-links-as-text", "Links between notes written as plain text");
    case "metadata-dropped":
      return t("io.loss.metadata-dropped", "Properties the other app cannot hold, left out");
  }
}

function skipText(r: SkipReason): string {
  switch (r) {
    case "ignored-folder":
      return t("io.skip.ignored-folder", "app settings folder");
    case "html-twin":
      return t("io.skip.html-twin", "HTML copy of a note");
    case "unsupported-type":
      return t("io.skip.unsupported-type", "not a type that is read");
    case "invalid-utf8":
      return t("io.skip.invalid-utf8", "not valid UTF-8 text");
    case "invalid-json":
      return t("io.skip.invalid-json", "not valid JSON");
    case "invalid-xml":
      return t("io.skip.invalid-xml", "not valid XML");
    case "invalid-frontmatter":
      return t("io.skip.invalid-frontmatter", "its frontmatter is not valid");
    case "not-a-review":
      return t("io.skip.not-a-review", "not a Flagmark review");
    case "too-large":
      return t("io.skip.too-large", "too large");
  }
}

const lossEntries = (lossy: Readonly<Partial<Record<LossKind, number>>>): [LossKind, number][] =>
  (Object.entries(lossy) as [LossKind, number][]).filter(([, n]) => n > 0);

const MAX_LISTED = 50;

/** The report as plain text, in the UI language, for copying. */
export function reportText(r: InteropReport): string {
  const lines: string[] = [];
  if (r.kind === "import") {
    lines.push(
      t("io.report.importTitle", "Import from {app}", { app: r.app }),
      t("io.report.stored", "Notes added: {n}", { n: r.stored }),
      t("io.report.group", "Group: {group}", { group: r.group }),
    );
    if (r.keptBoth > 0)
      lines.push(t("io.result.keptBoth", "Kept both (new id): {n}", { n: r.keptBoth }));
    if (r.updated > 0)
      lines.push(
        t("io.report.updated", "Notes updated (old text kept in history): {n}", { n: r.updated }),
      );
    if (r.skippedConflicts > 0)
      lines.push(
        t("io.result.skipped", "Skipped (id already exists): {n}", { n: r.skippedConflicts }),
      );
    if (r.trashed > 0)
      lines.push(t("io.report.trashed", "Added to the trash: {n}", { n: r.trashed }));
    if (r.attachments > 0)
      lines.push(t("io.report.attachments", "Attachments added: {n}", { n: r.attachments }));
    if (r.attachmentsNotStored > 0)
      lines.push(
        t("io.report.attachmentsFailed", "Attachments not stored: {n}", {
          n: r.attachmentsNotStored,
        }),
      );
    for (const f of r.failed)
      lines.push(
        t("io.result.refused", "Not imported: {name} ({reason})", {
          name: f.name,
          reason: t("io.reason.store", "it could not be stored"),
        }),
      );
  } else {
    lines.push(
      t("io.report.exportTitle", "Export to {app}", { app: r.app }),
      t("io.report.exported", "Notes exported: {n}", { n: r.stored }),
      t("io.report.file", "File: {name}", { name: r.fileName }),
    );
  }
  const loss = lossEntries(r.lossy);
  if (loss.length > 0) {
    lines.push("", t("io.report.lossy", "Not carried over exactly:"));
    for (const [k, n] of loss) lines.push(`- ${lossText(k)}: ${String(n)}`);
  }
  if (r.skippedFiles.length > 0) {
    lines.push("", t("io.report.skipped", "Files not imported:"));
    for (const s of r.skippedFiles.slice(0, MAX_LISTED))
      lines.push(`- ${s.path} (${skipText(s.reason)})`);
    if (r.skippedFiles.length > MAX_LISTED)
      lines.push(t("io.report.more", "...and {n} more", { n: r.skippedFiles.length - MAX_LISTED }));
  }
  if (r.fields.length > 0) {
    lines.push("", t("io.report.fields", "Properties kept only in this report:"));
    for (const f of r.fields.slice(0, MAX_LISTED)) lines.push(`- ${f.noteId} ${f.key}: ${f.value}`);
    if (r.fields.length > MAX_LISTED)
      lines.push(t("io.report.more", "...and {n} more", { n: r.fields.length - MAX_LISTED }));
  }
  return lines.join("\n");
}

function useModal(open: boolean) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  return ref;
}

function LossList({ lossy }: { lossy: Readonly<Partial<Record<LossKind, number>>> }) {
  const loss = lossEntries(lossy);
  if (loss.length === 0) return null;
  return (
    <ul data-testid="interop-lossy">
      {loss.map(([k, n]) => (
        <li key={k} data-loss={k}>
          {lossText(k)}: {n}
        </li>
      ))}
    </ul>
  );
}

function Preview({ p }: { p: ImportPreview }) {
  const notes = p.result.notes;
  const attachments = notes.reduce((n, x) => n + x.attachments.length, 0);
  const trashed = notes.filter((n) => n.trashed).length;
  const skipped = p.result.report.skipped;
  const loss = lossEntries(p.result.report.lossy);
  return (
    <div class="dialog-body" data-testid="interop-preview-body">
      <h2 id="interop-preview-title">
        {t("io.interop.title", "Import from {app}", { app: appName(p.app) })}
      </h2>
      <div class="dialog-scroll">
        <p data-testid="interop-counts">
          {t("io.interop.notes", "{n} notes will be added.", { n: notes.length })}
        </p>
        <p>
          {t("io.interop.group", "They go into the new group:")}{" "}
          <strong data-testid="interop-group">{p.group}</strong>
        </p>
        <ul>
          {attachments > 0 && (
            <li data-testid="interop-attachments">
              {t("io.interop.attachments", "{n} attachments", { n: attachments })}
            </li>
          )}
          {trashed > 0 && (
            <li>{t("io.interop.trashed", "{n} notes go straight to the trash", { n: trashed })}</li>
          )}
          {skipped.length > 0 && (
            <li data-testid="interop-skipped">
              {t("io.interop.skipped", "{n} files will not be imported", { n: skipped.length })}
            </li>
          )}
        </ul>
        <h3>{t("io.interop.lossy", "What will not carry over exactly")}</h3>
        {loss.length === 0 ? (
          <p data-testid="interop-no-loss">{t("io.interop.noLoss", "Nothing is lost.")}</p>
        ) : (
          <LossList lossy={p.result.report.lossy} />
        )}
        {p.app === "notion" && (
          <label class="io-field">
            {t("io.interop.due", "Database column used as the due date")}
            <select
              data-testid="interop-due"
              value={p.due.mode}
              onChange={(e) =>
                void updatePreview(p, {
                  due: {
                    mode: e.currentTarget.value as "auto" | "none" | "named",
                    name: p.due.name,
                  },
                })
              }
            >
              <option value="auto">
                {t("io.interop.dueAuto", "Automatic (Due, Deadline or Date)")}
              </option>
              <option value="none">{t("io.interop.dueNone", "None")}</option>
              <option value="named">{t("io.interop.dueNamed", "A column named...")}</option>
            </select>
            {p.due.mode === "named" && (
              <input
                type="text"
                data-testid="interop-due-name"
                value={p.due.name}
                onChange={(e) =>
                  void updatePreview(p, { due: { mode: "named", name: e.currentTarget.value } })
                }
              />
            )}
          </label>
        )}
        {p.conflicts > 0 && (
          <fieldset class="io-field" data-testid="interop-conflicts">
            <legend>
              {t(
                "io.interop.conflicts",
                "{n} notes have an id that is already used here. Nothing is overwritten.",
                { n: p.conflicts },
              )}
            </legend>
            <label>
              <input
                type="radio"
                name="interop-conflict"
                checked={p.conflictChoice === "keep-both"}
                onChange={() => void updatePreview(p, { conflictChoice: "keep-both" })}
              />{" "}
              {t("io.conflict.keepBoth", "Keep both (new id)")}
            </label>
            <label>
              <input
                type="radio"
                name="interop-conflict"
                checked={p.conflictChoice === "skip"}
                onChange={() => void updatePreview(p, { conflictChoice: "skip" })}
              />{" "}
              {t("io.conflict.skip", "Skip them")}
            </label>
          </fieldset>
        )}
        {p.matches.length > 0 && (
          <fieldset class="io-field" data-testid="interop-matches">
            <legend>
              {t(
                "io.interop.matches",
                "{n} reviews are of a PDF you already have a review note for. Nothing is changed unless you choose to update.",
                { n: p.matches.length },
              )}
            </legend>
            <label>
              <input
                type="radio"
                name="interop-match"
                data-testid="interop-match-keep"
                checked={p.matchChoice === "keep-both"}
                onChange={() => void updatePreview(p, { matchChoice: "keep-both" })}
              />{" "}
              {t("io.match.keepBoth", "Keep both (add the new one as another note)")}
            </label>
            <label>
              <input
                type="radio"
                name="interop-match"
                data-testid="interop-match-update"
                checked={p.matchChoice === "update"}
                onChange={() => void updatePreview(p, { matchChoice: "update" })}
              />{" "}
              {t(
                "io.match.update",
                "Update the existing note with the new text (the old text stays in its history)",
              )}
            </label>
          </fieldset>
        )}
        {skipped.length > 0 && (
          <details>
            <summary>{t("io.interop.skippedList", "Files that will not be imported")}</summary>
            <ul>
              {skipped.slice(0, MAX_LISTED).map((s, i) => (
                <li key={i}>
                  {s.path} ({skipText(s.reason)})
                </li>
              ))}
              {skipped.length > MAX_LISTED && (
                <li>
                  {t("io.report.more", "...and {n} more", { n: skipped.length - MAX_LISTED })}
                </li>
              )}
            </ul>
          </details>
        )}
      </div>
      <div class="dialog-actions">
        <button type="button" data-testid="interop-cancel" onClick={cancelPreview}>
          {t("dialog.cancel", "Cancel")}
        </button>
        <button
          type="button"
          class="primary"
          autofocus
          disabled={notes.length === 0}
          data-testid="interop-confirm"
          onClick={() => void confirmImport(p)}
        >
          {t("io.interop.confirm", "Import")}
        </button>
      </div>
    </div>
  );
}

type ExportChoice = NonNullable<IoState["exportChoice"]>;

/** Which notes a plugin exporter may receive: nothing is sent to the plugin before the user presses Export. */
function ExportChooser({ c }: { c: ExportChoice }) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set(c.selected));
  const [filter, setFilter] = useState("");
  const q = filter.trim().toLocaleLowerCase();
  const shown = q
    ? c.notes.filter((n) => `${n.group} ${n.title}`.toLocaleLowerCase().includes(q))
    : c.notes;
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
  };
  const setAll = (on: boolean) => {
    const next = new Set(picked);
    for (const n of shown) {
      if (on) next.add(n.id);
      else next.delete(n.id);
    }
    setPicked(next);
  };
  return (
    <div class="dialog-body" data-testid="export-choice-body">
      <h2 id="export-choice-title">
        {t("io.exportChoice.title", "Export with {name}", { name: c.exporter })}
      </h2>
      <p>
        {t(
          "io.exportChoice.text",
          "The plugin {plugin} will receive the full text of the notes you choose here, and nothing else. A plugin that is not verified can pass what it reads on, so choose only notes you are willing to trust it with.",
          { plugin: c.plugin },
        )}
      </p>
      <input
        type="search"
        data-testid="export-choice-filter"
        placeholder={t("io.exportChoice.filter", "Filter notes")}
        aria-label={t("io.exportChoice.filter", "Filter notes")}
        value={filter}
        onInput={(e) => setFilter(e.currentTarget.value)}
      />
      <div class="io-field">
        <button type="button" data-testid="export-choice-all" onClick={() => setAll(true)}>
          {t("io.exportChoice.all", "Choose all shown")}
        </button>{" "}
        <button type="button" data-testid="export-choice-none" onClick={() => setAll(false)}>
          {t("io.exportChoice.none", "Clear all shown")}
        </button>
      </div>
      <div class="dialog-scroll">
        <ul class="io-choice-list" data-testid="export-choice-list">
          {shown.map((n) => (
            <li key={n.id}>
              <label>
                <input
                  type="checkbox"
                  data-note={n.id}
                  checked={picked.has(n.id)}
                  onChange={(e) => toggle(n.id, e.currentTarget.checked)}
                />{" "}
                {n.group ? `${n.group} / ${n.title}` : n.title}
              </label>
            </li>
          ))}
        </ul>
      </div>
      <p data-testid="export-choice-count">
        {t("io.exportChoice.count", "{n} notes chosen", { n: picked.size })}
      </p>
      <div class="dialog-actions">
        <button type="button" data-testid="export-choice-cancel" onClick={() => c.resolve(null)}>
          {t("dialog.cancel", "Cancel")}
        </button>
        <button
          type="button"
          class="primary"
          autofocus
          disabled={picked.size === 0}
          data-testid="export-choice-confirm"
          onClick={() => c.resolve([...picked])}
        >
          {t("io.exportChoice.confirm", "Export")}
        </button>
      </div>
    </div>
  );
}

function Report({ r }: { r: InteropReport }) {
  return (
    <div class="dialog-body" data-testid="interop-report-body">
      <h2 id="interop-report-title">
        {r.kind === "import"
          ? t("io.report.importTitle", "Import from {app}", { app: r.app })
          : t("io.report.exportTitle", "Export to {app}", { app: r.app })}
      </h2>
      <div class="dialog-scroll">
        <pre class="io-report" data-testid="interop-report-text">
          {reportText(r)}
        </pre>
        {r.undone && (
          <p data-testid="interop-undone">
            {t("io.report.undone", "The imported notes are in the trash.")}
          </p>
        )}
      </div>
      <div class="dialog-actions">
        {r.kind === "import" && r.stored > 0 && !r.undone && (
          <button type="button" data-testid="interop-undo" onClick={() => void undoImport(r)}>
            {t("io.report.undo", "Move imported notes to the trash")}
          </button>
        )}
        <button
          type="button"
          data-testid="interop-copy"
          onClick={() => void navigator.clipboard.writeText(reportText(r)).catch(() => undefined)}
        >
          {t("io.report.copy", "Copy report")}
        </button>
        <button
          type="button"
          class="primary"
          autofocus
          data-testid="interop-close"
          onClick={closeReport}
        >
          {t("dialog.close", "Close")}
        </button>
      </div>
    </div>
  );
}

export function InteropHost() {
  const io = useIoState();
  const inputRef = useRef<HTMLInputElement>(null);
  const choice = useRef<ImportChoice | null>(null);
  const pluginChoice = useRef<ImporterInfo | null>(null);
  const previewRef = useModal(io.preview !== null);
  const reportRef = useModal(io.report !== null && io.preview === null);
  const chooseRef = useModal(io.exportChoice !== null);

  useEffect(() => {
    registerInteropPicker((c) => {
      const el = inputRef.current;
      if (!el) return;
      choice.current = c;
      pluginChoice.current = null;
      el.accept = acceptFor(c.pick);
      el.multiple = c.pick === "enex" || c.pick === "md";
      el.webkitdirectory = c.pick === "folder";
      el.click();
    });
    registerPluginPicker((info) => {
      const el = inputRef.current;
      if (!el) return;
      choice.current = null;
      pluginChoice.current = info;
      el.accept = acceptForPlugin(info);
      el.multiple = true;
      el.webkitdirectory = false;
      el.click();
    });
    return () => {
      registerInteropPicker(null);
      registerPluginPicker(null);
    };
  }, []);

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        data-testid="interop-input"
        class="visually-hidden-input"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => {
          const el = e.currentTarget;
          const files = [...(el.files ?? [])];
          el.value = ""; // picking the same file again must fire change again
          const c = choice.current;
          const plugin = pluginChoice.current;
          if (plugin) void runPluginImport(plugin, files);
          else if (c) void beginInteropImport(c.app, c.pick, files);
        }}
      />
      <dialog
        ref={previewRef}
        class="dialog"
        data-testid="interop-preview"
        data-backdrop="keep"
        aria-labelledby="interop-preview-title"
        onCancel={(e) => {
          e.preventDefault();
          cancelPreview();
        }}
      >
        {io.preview && <Preview p={io.preview} />}
      </dialog>
      <dialog
        ref={chooseRef}
        class="dialog"
        data-testid="export-choice"
        data-backdrop="keep"
        aria-labelledby="export-choice-title"
        onCancel={(e) => {
          e.preventDefault();
          io.exportChoice?.resolve(null);
        }}
      >
        {io.exportChoice && <ExportChooser c={io.exportChoice} />}
      </dialog>
      <dialog
        ref={reportRef}
        class="dialog"
        data-testid="interop-report"
        data-backdrop="keep"
        aria-labelledby="interop-report-title"
        onCancel={(e) => {
          e.preventDefault();
          closeReport();
        }}
      >
        {io.report && io.preview === null && <Report r={io.report} />}
      </dialog>
    </>
  );
}
