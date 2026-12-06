// The Attachments view: every file stored with a note on this device, its size and date, the note that holds it, and
// what can be done with it (open, save, put into the open note, drag into the editor, move to the trash).
import { useEffect, useRef, useState } from "preact/hooks";
import type { StorageBackend } from "@postapad/core";
import { t, useLang } from "../i18n";
import { setIoState } from "../io/state";
import { saveAs } from "../viewer/save";
import {
  allEntries,
  canWrite,
  flushPending,
  getBackend,
  openNote,
  subscribeNotes,
} from "../notes/store";
import {
  filterRows,
  trashIfUnused,
  loadInventory,
  sortRows,
  totalBytes,
  type AttachmentRow,
  type InventoryFilter,
  type InventorySort,
} from "./inventory";
import { ATTACHMENT_MIME, encodeAttachmentRef } from "./drag";
import { canAttachFile, insertStoredAttachment } from "./attach";
import { openFile } from "./chip";
import { badgeLabel, formatSize } from "./kinds";
import "./attachments.css";

const rowKey = (r: AttachmentRow): string => `${r.noteId}/${r.name}`;

function backendOrNull(): StorageBackend | null {
  try {
    return getBackend();
  } catch {
    return null;
  }
}

const noteTitleOf = (title: string, untitled: boolean): string =>
  untitled ? t("sidebar.untitled", "Untitled") : title;

const dateOf = (ms: number): string =>
  new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** Re-reads the list whenever notes or attachments change (one read at a time; a change meanwhile queues one more). */
function useInventory(): { rows: AttachmentRow[]; loading: boolean; reload: () => void } {
  const [rows, setRows] = useState<AttachmentRow[]>([]);
  const [loading, setLoading] = useState(true);
  const gen = useRef({ running: false, again: false, dead: false, fails: 0 });

  const reload = (): void => {
    const g = gen.current;
    if (g.running) {
      g.again = true;
      return;
    }
    const b = backendOrNull();
    if (!b) return;
    g.running = true;
    const queued = (): boolean => g.again; // set by a reload that came in while reading
    void (async () => {
      try {
        do {
          g.again = false;
          const notes = allEntries().map((e) => ({
            id: e.id,
            title: noteTitleOf(e.title, e.untitled),
            trashed: e.trashedAt !== null,
          }));
          const next = await loadInventory(b, notes);
          if (!g.dead) setRows(next);
        } while (queued() && !g.dead);
        g.fails = 0;
      } catch (err) {
        console.warn("attachments: could not list the files", err);
        // Keep the rows shown so far (never a half-read list) and try again a few times.
        if (!g.dead && g.fails++ < 5) setTimeout(() => !g.dead && reload(), 3000);
      } finally {
        g.running = false;
        if (!g.dead) setLoading(false);
      }
    })();
  };

  useEffect(() => {
    gen.current.dead = false;
    const offs = [subscribeNotes(reload)];
    const b = backendOrNull();
    if (b) offs.push(b.watch((e) => e.kind === "blob" && reload()));
    reload();
    return () => {
      gen.current.dead = true;
      offs.forEach((off) => off());
    };
  }, []);
  return { rows, loading, reload };
}

async function saveRow(r: AttachmentRow): Promise<void> {
  const b = backendOrNull();
  if (!b) return;
  try {
    await saveAs(r.name, await b.getBlob(r.noteId, r.name));
  } catch (err) {
    console.warn("attachments: could not save the file", err);
    setIoState({ error: t("attach.saveFailed", "The file could not be saved.") });
  }
}

async function setTrashed(r: AttachmentRow, trash: boolean): Promise<void> {
  const b = backendOrNull();
  if (!b) return;
  try {
    if (trash) {
      if (!(await trashIfUnused(b, r.noteId, r.name, flushPending))) {
        setIoState({
          error: t(
            "attachments.deleteInUse",
            "A file shown in a note cannot be deleted. Remove its line from the note first.",
          ),
        });
      }
    } else await b.restoreBlob(r.noteId, r.name);
  } catch (err) {
    console.warn("attachments: could not change the file", err);
    setIoState({
      error: trash
        ? t("attachments.deleteFailed", "The file could not be moved to the trash.")
        : t("attachments.restoreFailed", "The file could not be restored."),
    });
  }
}

function Row({
  r,
  confirming,
  setConfirming,
}: {
  r: AttachmentRow;
  confirming: boolean;
  setConfirming: (on: boolean) => void;
}) {
  const deleted = r.trashedAt !== null;
  const writable = canWrite();
  const canDelete = !deleted && !r.embedded && !r.noteTrashed && writable;
  return (
    <li
      class="attv-row"
      data-testid="attachment-row"
      data-name={r.name}
      data-embedded={r.embedded ? "true" : "false"}
      draggable={!deleted}
      onDragStart={(e) => {
        if (deleted || !e.dataTransfer) return;
        e.dataTransfer.setData(
          ATTACHMENT_MIME,
          encodeAttachmentRef({ noteId: r.noteId, name: r.name }),
        );
        e.dataTransfer.effectAllowed = "copyLink";
      }}
    >
      <span class="att-badge" aria-hidden="true">
        {badgeLabel(r.name)}
      </span>
      <div class="attv-main">
        <span class="attv-name" data-testid="attachment-row-name">
          {r.name}
        </span>
        <span class="attv-meta">
          {r.type || t("attachments.typeUnknown", "unknown type")} · {formatSize(r.size)} ·{" "}
          {dateOf(r.modifiedAt)}
        </span>
        <span class="attv-meta">
          <button
            type="button"
            class="attv-note"
            data-testid="attachment-note"
            onClick={() => void openNote(r.noteId)}
          >
            {r.noteTitle}
          </button>
          {r.noteTrashed ? ` (${t("attachments.noteInTrash", "note in the trash")})` : ""}
          {deleted
            ? ` · ${t("attachments.deleted", "Deleted")}`
            : r.embedded
              ? ` · ${t("attachments.embedded", "Shown in the note")}`
              : ` · ${t("attachments.unused", "Not shown in any note")}`}
        </span>
        {confirming && (
          <span class="attv-confirm" role="alert">
            {t(
              "attachments.confirmDelete",
              "Move {name} to the trash? It stays on this device and can be restored under Deleted.",
              { name: r.name },
            )}{" "}
            <button
              type="button"
              class="btn btn--sm btn--danger"
              data-testid="attachment-delete-confirm"
              onClick={() => {
                setConfirming(false);
                void setTrashed(r, true);
              }}
            >
              {t("attachments.moveToTrash", "Move to trash")}
            </button>
            <button type="button" class="btn btn--sm" onClick={() => setConfirming(false)}>
              {t("dialog.cancel", "Cancel")}
            </button>
          </span>
        )}
      </div>
      <div class="attv-actions">
        {deleted ? (
          <button
            type="button"
            class="btn btn--sm"
            data-testid="attachment-restore"
            disabled={!writable || r.noteTrashed}
            onClick={() => void setTrashed(r, false)}
          >
            {t("attachments.restore", "Restore")}
          </button>
        ) : (
          <>
            <button
              type="button"
              class="btn btn--sm"
              data-testid="attachment-open"
              onClick={() => openFile({ noteId: r.noteId, name: r.name, size: r.size })}
            >
              {t("attach.open", "Open")}
            </button>
            <button
              type="button"
              class="btn btn--sm"
              data-testid="attachment-save"
              onClick={() => void saveRow(r)}
            >
              {t("attach.saveAs", "Save as…")}
            </button>
            <button
              type="button"
              class="btn btn--sm"
              data-testid="attachment-insert"
              disabled={!canAttachFile()}
              title={t(
                "attachments.insertHint",
                "Insert into the open note (or drag the row into the editor)",
              )}
              onClick={() => void insertStoredAttachment({ noteId: r.noteId, name: r.name })}
            >
              {t("attachments.insert", "Insert into note")}
            </button>
            <button
              type="button"
              class="btn btn--sm"
              data-testid="attachment-delete"
              disabled={!canDelete}
              title={
                r.embedded
                  ? t(
                      "attachments.deleteInUse",
                      "A file shown in a note cannot be deleted. Remove its line from the note first.",
                    )
                  : undefined
              }
              onClick={() => setConfirming(true)}
            >
              {t("attachments.delete", "Delete")}
            </button>
          </>
        )}
      </div>
    </li>
  );
}

export function AttachmentsView() {
  useLang();
  const { rows, loading } = useInventory();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<InventoryFilter>("all");
  const [sort, setSort] = useState<InventorySort>("name");
  const [confirm, setConfirm] = useState<string | null>(null);

  const live = rows.filter((r) => r.trashedAt === null);
  const shown = sortRows(filterRows(rows, query, filter), sort);
  return (
    <div class="attv" data-testid="attachments-view">
      <p class="attv-intro" data-testid="attachments-intro">
        {t(
          "attachments.intro",
          "Files are stored in this browser's storage on this device and are included in the .zip export.",
        )}
      </p>
      <p class="attv-total" data-testid="attachments-total">
        {t("attachments.total", "{count} files, {size} stored", {
          count: live.length,
          size: formatSize(totalBytes(rows)),
        })}
      </p>
      <div class="attv-tools">
        <input
          type="search"
          class="attv-search"
          data-testid="attachments-search"
          placeholder={t("attachments.search", "Search files and notes")}
          aria-label={t("attachments.search", "Search files and notes")}
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
        />
        <select
          data-testid="attachments-filter"
          aria-label={t("attachments.filter", "Show")}
          value={filter}
          onChange={(e) => setFilter((e.target as HTMLSelectElement).value as InventoryFilter)}
        >
          <option value="all">{t("attachments.filter.all", "All files")}</option>
          <option value="unused">{t("attachments.filter.unused", "Not shown in a note")}</option>
          <option value="deleted">{t("attachments.filter.deleted", "Deleted")}</option>
        </select>
        <select
          data-testid="attachments-sort"
          aria-label={t("attachments.sort", "Sort by")}
          value={sort}
          onChange={(e) => setSort((e.target as HTMLSelectElement).value as InventorySort)}
        >
          <option value="name">{t("attachments.sort.name", "Name")}</option>
          <option value="size">{t("attachments.sort.size", "Size")}</option>
          <option value="date">{t("attachments.sort.date", "Date")}</option>
        </select>
      </div>
      {loading ? (
        <p class="views-empty">{t("views.loading", "Reading notes...")}</p>
      ) : shown.length === 0 ? (
        <p class="views-empty" data-testid="attachments-empty">
          {rows.length === 0
            ? t("attachments.none", "No files are attached to any note yet.")
            : t("attachments.noMatch", "No file matches.")}
        </p>
      ) : (
        <ul class="attv-list">
          {shown.map((r) => (
            <Row
              key={rowKey(r)}
              r={r}
              confirming={confirm === rowKey(r)}
              setConfirming={(on) => setConfirm(on ? rowKey(r) : null)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
