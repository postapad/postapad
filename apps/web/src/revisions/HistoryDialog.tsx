// History of one note: its snapshots (newest first), a diff of the chosen one against the current note or the
// snapshot before it, "Save snapshot now", "Restore this version" (which keeps the replaced text as a snapshot) and
// the record of snapshots the retention rule removed. Read-only tabs can look but not change anything.
import type { NoteRecord, PruneRecord, RevisionHistory, RevisionInfo } from "@postapad/core";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { getLang, t, useLang } from "../i18n";
import { getEntry, subscribeNotes } from "../notes/store";
import { subscribeSettings } from "../settings";
import { requestRepoHistory } from "../git/history/request";
import { DiffView } from "./DiffView";
import { AuthorChip, AuthorFilter } from "./AuthorChips";
import { diffAuthors, hasAuthor, historyAuthors, revisionAuthors } from "./authors";
import { LedgerPanel } from "./LedgerPanel";
import { onHistoryRequest, type HistoryRequest } from "./request";
import {
  canChangeHistory,
  historyForAll,
  isTracked,
  restoreRevision,
  revisionBackend,
  setNoteTracked,
  snapshotNow,
} from "./state";
import "./history.css";
import "../shell/dialogs-cubical.css";

type Compare = "current" | "previous";

function when(at: number): string {
  return new Intl.DateTimeFormat(getLang(), { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(at),
  );
}

export function sizeText(bytes: number): string {
  if (bytes < 1024) return t("history.size.bytes", "{n} B", { n: bytes });
  if (bytes < 1024 * 1024) return t("history.size.kb", "{n} KB", { n: (bytes / 1024).toFixed(1) });
  return t("history.size.mb", "{n} MB", { n: (bytes / 1024 / 1024).toFixed(1) });
}

function reasonText(r: RevisionInfo, all: readonly RevisionInfo[]): string {
  switch (r.reason) {
    case "auto":
      return t("history.reason.auto", "Automatic");
    case "manual":
      return t("history.reason.manual", "Saved by you");
    case "before-ai":
      return t("history.reason.beforeAi", "Before an AI change");
    case "before-restore":
      return t("history.reason.beforeRestore", "Before a restore");
    case "restore": {
      const from = all.find((x) => x.id === r.restoredFrom);
      return from
        ? t("history.reason.restoreFrom", "Restored from {time}", { time: when(from.at) })
        : t("history.reason.restore", "Restored");
    }
  }
}

function prunedText(p: PruneRecord): string {
  return t("history.pruned.item", "{time}: {count} snapshots ({size}) removed", {
    time: when(p.at),
    count: p.count,
    size: sizeText(p.size),
  });
}

export function HistoryDialog() {
  useLang();
  const [req, setReq] = useState<HistoryRequest | null>(null);
  const [history, setHistory] = useState<RevisionHistory | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [currentRev, setCurrentRev] = useState<NoteRecord["rev"] | null>(null);
  const [authorFilter, setAuthorFilter] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [compare, setCompare] = useState<Compare>("current");
  const [texts, setTexts] = useState<ReadonlyMap<string, string>>(new Map());
  const [message, setMessage] = useState<{ text: string; warn: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [, bump] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const id = req?.id ?? null;

  useEffect(() => {
    onHistoryRequest((r) => {
      setMessage(null);
      setHistory(null);
      setCurrent(null);
      setCurrentRev(null);
      setAuthorFilter(null);
      setSelected(null);
      setTexts(new Map());
      setCompare("current");
      setReq(r);
    });
    return () => onHistoryRequest(null);
  }, []);

  // Write access, trash state and the tracking setting change while the dialog is open.
  useEffect(() => {
    const offNotes = subscribeNotes(() => bump((n) => n + 1));
    const offSettings = subscribeSettings(() => bump((n) => n + 1));
    return () => {
      offNotes();
      offSettings();
    };
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (req && !el.open) el.showModal();
    if (!req && el.open) el.close();
    if (!req && restoreFocus.current) {
      restoreFocus.current.focus();
      restoreFocus.current = null;
    }
  }, [req]);

  // Load the history and the current text, and again whenever they change (any tab).
  useEffect(() => {
    if (id === null) return;
    const b = revisionBackend();
    if (!b) return;
    let alive = true;
    const load = async () => {
      try {
        const [h, rec] = await Promise.all([b.listRevisions(id), b.read(id)]);
        if (!alive) return;
        setHistory(h);
        setCurrent(rec.text);
        setCurrentRev(rec.rev);
        setSelected((sel) =>
          sel !== null && h.revisions.some((r) => r.id === sel)
            ? sel
            : (h.revisions[0]?.id ?? null),
        );
      } catch (err) {
        console.warn("could not read the note history", err);
        if (alive)
          setMessage({
            text: t("history.loadFailed", "The history could not be read."),
            warn: true,
          });
      }
    };
    void load();
    const off = b.watch((e) => {
      if ((e.kind === "revision" && e.noteId === id) || (e.kind === "note" && e.id === id))
        void load();
      else if (e.kind === "reset") void load();
    });
    return () => {
      alive = false;
      off();
    };
  }, [id]);

  const revisions = history?.revisions ?? [];
  // Revision authors: chips per snapshot, a filter by author, the "Changed by" line of the diff.
  const authors = useMemo(() => historyAuthors(history?.revisions ?? []), [history]);
  const authorMap = useMemo(() => new Map(authors.map((a) => [a.key, a])), [authors]);
  const filter = authors.some((a) => a.key === authorFilter) ? authorFilter : null;
  const shown = (r: RevisionInfo) => filter === null || hasAuthor(r, filter);
  // A snapshot the filter hides is not the chosen one: the newest shown one is.
  const shownSelected =
    filter === null || revisions.some((r) => r.id === selected && shown(r))
      ? selected
      : (revisions.find(shown)?.id ?? null);
  const index = revisions.findIndex((r) => r.id === shownSelected);
  // The list rows: index `i` in the whole history (test ids stay stable under the filter), with their authors.
  const listed = revisions.flatMap((r, i) =>
    shown(r) ? [{ r, i, by: revisionAuthors(r, authorMap) }] : [],
  );
  const chosen = index >= 0 ? revisions[index]! : null;
  const previous = index >= 0 ? (revisions[index + 1] ?? null) : null;

  // Fetch the texts the diff needs (kept per revision id; a revision's text never changes).
  useEffect(() => {
    if (id === null) return;
    const b = revisionBackend();
    const need = [chosen, compare === "previous" ? previous : null].filter(
      (r): r is RevisionInfo => r !== null && !texts.has(r.id),
    );
    if (!b || need.length === 0) return;
    let alive = true;
    Promise.all(need.map((r) => b.readRevision(id, r.id))).then(
      (recs) => {
        if (!alive) return;
        setTexts((old) => {
          const next = new Map(old);
          for (const r of recs) next.set(r.id, r.text);
          return next;
        });
      },
      (err: unknown) => console.warn("could not read a snapshot", err),
    );
    return () => {
      alive = false;
    };
  }, [id, chosen?.id, previous?.id, compare]);

  const close = () => {
    restoreFocus.current = req?.opener ?? null;
    setReq(null);
  };

  const entry = id === null ? undefined : getEntry(id);
  const supported = revisionBackend() !== null;
  const writable = canChangeHistory();
  const trashed = entry?.trashedAt != null;
  const tracked = id !== null && isTracked(id);
  const all = historyForAll();
  const volatile = supported && !revisionBackend()!.capabilities.persistent;
  const vaultView = req !== null && req.id === null;
  const title = entry ? (entry.untitled ? t("sidebar.untitled", "Untitled") : entry.title) : "";

  const run = async (fn: () => Promise<{ text: string; warn: boolean } | null>) => {
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await fn());
    } finally {
      setBusy(false);
    }
  };
  const failure = (reason: string): { text: string; warn: boolean } => {
    switch (reason) {
      case "full":
        return {
          text: t(
            "history.error.full",
            "Storage is full, so the snapshot could not be saved. Nothing was lost, and no old snapshot was removed to make room.",
          ),
          warn: true,
        };
      case "trashed":
        return {
          text: t("history.error.trashed", "The note is in the Trash. Restore it first."),
          warn: true,
        };
      case "changed":
        return {
          text: t(
            "history.error.changed",
            "The note changed meanwhile. Nothing was restored; try again.",
          ),
          warn: true,
        };
      case "elsewhere":
        return {
          text: t(
            "history.error.elsewhere",
            "This note is being edited in another window. Take over editing first, then restore.",
          ),
          warn: true,
        };
      case "read-only":
        return {
          text: t("history.error.readOnly", "History cannot be changed in this tab right now."),
          warn: true,
        };
      default:
        return {
          text: t("history.error.failed", "That did not work. Nothing was lost."),
          warn: true,
        };
    }
  };
  const onSnapshot = () =>
    run(async () => {
      if (id === null) return null;
      const r = await snapshotNow(id);
      if (!r.ok) return failure(r.reason);
      setSelected(r.revision.id);
      setAuthorFilter(null); // the new snapshot is shown, whoever the filter showed
      return r.created
        ? { text: t("history.saved", "Snapshot saved."), warn: false }
        : {
            text: t(
              "history.unchanged",
              "No changes since the last snapshot; nothing new was saved.",
            ),
            warn: false,
          };
    });
  const onRestore = () =>
    run(async () => {
      if (id === null || !chosen) return null;
      const r = await restoreRevision(id, chosen.id);
      if (!r.ok) return failure(r.reason);
      setSelected(null);
      setCompare("current");
      return r.changed
        ? {
            text: t(
              "history.restored",
              "Restored. The text it replaced was kept as a snapshot, so you can go back.",
            ),
            warn: false,
          }
        : { text: t("history.restoreSame", "The note already has this text."), warn: false };
    });

  const before =
    chosen === null
      ? null
      : compare === "current"
        ? (texts.get(chosen.id) ?? null)
        : previous === null
          ? ""
          : (texts.get(previous.id) ?? null);
  const after =
    chosen === null ? null : compare === "current" ? current : (texts.get(chosen.id) ?? null);

  return (
    <dialog
      ref={ref}
      class="dialog dialog-long history-dialog"
      data-has-snapshots={revisions.length > 0 ? "true" : "false"}
      data-testid="history-dialog"
      aria-labelledby="history-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      {req && (
        <div class="dialog-body">
          <h2 id="history-title">
            {vaultView
              ? t("history.vaultTitle", "Verify history")
              : t("history.title", "History of “{title}”", { title })}
          </h2>
          <div class="dialog-scroll">
            {vaultView ? (
              <LedgerPanel noteId={null} />
            ) : !supported ? (
              <p class="dialog-note">
                {t("history.unsupported", "This storage does not keep a revision history.")}
              </p>
            ) : (
              <>
                <div class="history-status">
                  <label class="history-track">
                    <input
                      type="checkbox"
                      data-testid="history-track"
                      checked={tracked}
                      disabled={all || id === null}
                      onChange={(e) => id !== null && setNoteTracked(id, e.currentTarget.checked)}
                    />
                    {t("history.track", "Save snapshots of this note automatically")}
                  </label>
                  <p class="history-hint">
                    {all
                      ? t(
                          "history.track.all",
                          "History is on for every note (Settings). A snapshot is saved 5 minutes after the last change.",
                        )
                      : tracked
                        ? t(
                            "history.track.on",
                            "A snapshot is saved 5 minutes after the last change.",
                          )
                        : t(
                            "history.track.off",
                            "Automatic snapshots are off for this note. Snapshots you save yourself are kept.",
                          )}
                  </p>
                  {volatile && (
                    <p class="history-hint history-warn" role="status">
                      {t(
                        "history.volatile",
                        "Storage is not kept in this browser: the history is lost when this tab closes.",
                      )}
                    </p>
                  )}
                  {!writable && (
                    <p class="history-hint" role="status" data-testid="history-readonly">
                      {t(
                        "history.readOnly",
                        "This tab is read-only: you can look at the history but not save or restore.",
                      )}
                    </p>
                  )}
                  {writable && trashed && (
                    <p class="history-hint" role="status">
                      {t(
                        "history.trashed",
                        "The note is in the Trash: restore it to save or restore snapshots.",
                      )}
                    </p>
                  )}
                </div>
                <div class="history-actions">
                  <button
                    type="button"
                    class="btn btn--sm btn--primary"
                    data-testid="history-snapshot"
                    disabled={!writable || trashed || busy}
                    onClick={() => void onSnapshot()}
                  >
                    {t("history.snapshot", "Save snapshot now")}
                  </button>
                  <button
                    type="button"
                    class="btn btn--sm"
                    data-testid="history-restore"
                    disabled={!writable || trashed || busy || !chosen || entry?.readOnly === true}
                    onClick={() => void onRestore()}
                  >
                    {t("history.restore", "Restore this version")}
                  </button>
                  <button
                    type="button"
                    class="btn btn--sm"
                    data-testid="history-repo"
                    disabled={id === null}
                    onClick={(e) => {
                      if (id === null) return;
                      // This button goes away with this dialog: focus returns to what opened this one.
                      const own = req.opener;
                      const opener = own?.isConnected ? own : e.currentTarget;
                      close();
                      requestRepoHistory({ kind: "note", id, opener });
                    }}
                  >
                    {t("history.repo", "Repository history...")}
                  </button>
                </div>
                {message && (
                  <p
                    class={message.warn ? "history-message history-warn" : "history-message"}
                    role={message.warn ? "alert" : "status"}
                    data-testid="history-message"
                  >
                    {message.text}
                  </p>
                )}
                {authors.length > 0 && revisions.length > 0 && (
                  <AuthorFilter authors={authors} value={filter} onChange={setAuthorFilter} />
                )}
                {history && revisions.length === 0 ? (
                  <p class="dialog-note" data-testid="history-empty">
                    {t("history.empty", "No snapshots yet.")}
                  </p>
                ) : (
                  <div class="history-main">
                    <fieldset class="history-list" data-testid="history-list">
                      <legend>{t("history.list", "Snapshots")}</legend>
                      {listed.map(({ r, i, by }) => (
                        <label key={r.id} class="history-item">
                          <input
                            type="radio"
                            name="history-revision"
                            value={r.id}
                            checked={r.id === shownSelected}
                            data-testid={`history-rev-${i}`}
                            data-reason={r.reason}
                            onChange={() => setSelected(r.id)}
                          />
                          <span class="history-when">{when(r.at)}</span>
                          <span class="history-reason">{reasonText(r, revisions)}</span>
                          <span class="history-size">{sizeText(r.size)}</span>
                          {by.length > 0 && (
                            <span class="history-authors" data-testid="history-rev-authors">
                              {by.map((a) => (
                                <AuthorChip key={a.key} author={a} />
                              ))}
                            </span>
                          )}
                        </label>
                      ))}
                    </fieldset>
                    <div class="history-diff">
                      <label class="history-compare">
                        {t("history.compare", "Show")}{" "}
                        <select
                          data-testid="history-compare"
                          value={compare}
                          onChange={(e) => setCompare(e.currentTarget.value as Compare)}
                        >
                          <option value="current">
                            {t(
                              "history.compare.current",
                              "Changes from this snapshot to the current note",
                            )}
                          </option>
                          <option value="previous">
                            {t("history.compare.previous", "Changes from the snapshot before it")}
                          </option>
                        </select>
                      </label>
                      {before !== null && after !== null ? (
                        <DiffView
                          key={`${chosen?.id}:${compare}`}
                          before={before}
                          after={after}
                          authors={diffAuthors(
                            revisions,
                            index,
                            compare,
                            authorMap,
                            revisions[0]?.noteRev === currentRev,
                          )}
                        />
                      ) : (
                        <p class="dialog-note">{t("history.loading", "Loading…")}</p>
                      )}
                    </div>
                  </div>
                )}
                {history && history.pruned.length > 0 && (
                  <details class="history-pruned" data-testid="history-pruned">
                    <summary>
                      {t(
                        "history.pruned",
                        "{count} older snapshots were removed by the keep rule (all for 7 days, then one a day for 90 days, then one a week; at most 200)",
                        { count: history.pruned.reduce((n, p) => n + p.count, 0) },
                      )}
                    </summary>
                    <ul>
                      {history.pruned.map((p, i) => (
                        <li key={i}>{prunedText(p)}</li>
                      ))}
                    </ul>
                  </details>
                )}
                <LedgerPanel noteId={id} />
              </>
            )}
          </div>
          <div class="dialog-actions">
            <button type="button" data-testid="history-close" onClick={close}>
              {t("dialog.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
