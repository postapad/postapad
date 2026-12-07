// Repository history of the open note: the commits that touched its file, the text at a commit, a diff against the
// current note (the same diff view as the local history) and "Restore this version", a normal write that first keeps
// the replaced text as a local snapshot. A second mode lists notes deleted from the repository so that one can come
// back as a new note titled `Recovered: …`. Nothing here syncs.
import { StorageError, formatDateTime, ulid } from "@postapad/core";
import { useEffect, useRef, useState } from "preact/hooks";
import { getLang, t, useLang } from "../../i18n";
import { getBackend, getEntry, refreshNote, saveText, flushPending } from "../../notes/store";
import { DiffView } from "../../revisions/DiffView";
import { snapshotNow } from "../../revisions/state";
import { showToast } from "../../shell/toast";
import "../../revisions/history.css";
import { getGitAccess } from "../backup-store";
import { maskedError } from "../messages";
import {
  earlierHistoryNotInRepo,
  findDeletedNotes,
  groupOfPath,
  listNoteHistory,
  notePathAtBase,
  readBlobText,
  recoveredNoteText,
  textAt,
  type DeletedNote,
  type NoteCommit,
} from "./repo-history";
import { onRepoHistoryRequest, type RepoHistoryRequest } from "./request";

const when = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : new Intl.DateTimeFormat(getLang(), { dateStyle: "medium", timeStyle: "short" }).format(d);
};

interface Loaded {
  path: string | null;
  commits: NoteCommit[];
  next: string | null;
  connectedAt: number;
  branch: string;
}

export function RepoHistoryDialog() {
  useLang();
  const [req, setReq] = useState<RepoHistoryRequest | null>(null);
  const [data, setData] = useState<Loaded | null>(null);
  const [deleted, setDeleted] = useState<DeletedNote[] | null>(null);
  const [deletedNext, setDeletedNext] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [texts, setTexts] = useState<ReadonlyMap<string, string | null>>(new Map());
  const [current, setCurrent] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; warn: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const branchRef = useRef("");
  const id = req?.kind === "note" ? req.id : null;

  const fail = (err: unknown) => {
    console.warn("repository history failed:", maskedError(err));
    setMessage({
      text: t(
        "repohistory.failed",
        "The repository could not be read. Check the connection and try again.",
      ),
      warn: true,
    });
  };

  useEffect(() => {
    onRepoHistoryRequest((r) => {
      opener.current = r.opener;
      setData(null);
      setDeleted(null);
      setDeletedNext(null);
      setSelected(null);
      setTexts(new Map());
      setCurrent(null);
      setMessage(null);
      setReq(r);
    });
    return () => onRepoHistoryRequest(null);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (req && !el.open) el.showModal();
    if (!req && el.open) {
      el.close();
      opener.current?.focus();
    }
  }, [req]);

  // Load the first page (note mode) or the deleted notes (recover mode).
  useEffect(() => {
    if (!req) return;
    const live = { on: true };
    void (async () => {
      try {
        const { connection, state, vaultId } = getGitAccess();
        const st = await state.load(vaultId);
        if (st === null) {
          if (live.on) setData({ path: null, commits: [], next: null, connectedAt: 0, branch: "" });
          return;
        }
        branchRef.current = st.repo.branch;
        const transport = await connection.transport();
        if (req.kind === "recover") {
          const page = await findDeletedNotes(transport, st.repo.branch);
          if (live.on) {
            setDeleted(page.notes);
            setDeletedNext(page.next);
          }
          return;
        }
        const path = await notePathAtBase(state, vaultId, st, req.id);
        const page =
          path === null
            ? { items: [], next: null }
            : await listNoteHistory(transport, st.repo.branch, path, req.id);
        const rec = await getBackend().read(req.id);
        if (!live.on) return;
        setCurrent(rec.text);
        setData({
          path,
          commits: [...page.items],
          next: page.next,
          connectedAt: st.connectedAt,
          branch: st.repo.branch,
        });
        setSelected(page.items[0]?.commit.sha ?? null);
      } catch (err) {
        if (live.on) fail(err);
      }
    })();
    return () => {
      live.on = false;
    };
  }, [req]);

  const commit = data?.commits.find((c) => c.commit.sha === selected) ?? null;
  const del = deleted?.find((d) => d.sha === selected) ?? null;

  // The text of the chosen commit (or deleted file).
  useEffect(() => {
    if (selected === null || texts.has(selected)) return;
    const live = { on: true };
    void (async () => {
      try {
        const transport = await getGitAccess().connection.transport();
        let text: string | null = null;
        if (commit) text = await textAt(transport, commit.commit, commit.path);
        else if (del) text = await readBlobText(transport, del.sha);
        if (live.on) setTexts((m) => new Map(m).set(selected, text));
      } catch (err) {
        if (live.on) fail(err);
      }
    })();
    return () => {
      live.on = false;
    };
  }, [selected, commit, del, data]);

  const close = () => setReq(null);
  const more = async () => {
    setBusy(true);
    try {
      const transport = await getGitAccess().connection.transport();
      if (req?.kind === "recover") {
        if (deletedNext === null) return;
        const page = await findDeletedNotes(transport, branchRef.current, deletedNext);
        const have = new Set((deleted ?? []).map((d) => d.path));
        setDeleted([...(deleted ?? []), ...page.notes.filter((n) => !have.has(n.path))]);
        setDeletedNext(page.next);
      } else if (data?.next && data.path && id !== null) {
        const page = await listNoteHistory(transport, data.branch, data.path, id, data.next);
        setData({ ...data, commits: [...data.commits, ...page.items], next: page.next });
      }
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const onRestore = async () => {
    const text = selected === null ? null : (texts.get(selected) ?? null);
    if (id === null || text === null) return;
    setBusy(true);
    setMessage(null);
    try {
      await flushPending(id);
      const rec = await getBackend().read(id);
      if (rec.text === text) {
        setMessage({ text: t("repohistory.same", "The note already has this text."), warn: false });
      } else {
        await snapshotNow(id); // the replaced text stays recoverable
        await saveText(id, text, rec.rev);
        setCurrent(text);
        setMessage({
          text: t(
            "repohistory.restored",
            "Restored. The text it replaced was kept as a snapshot. The next Sync pushes the restored version.",
          ),
          warn: false,
        });
      }
    } catch (err) {
      if (err instanceof StorageError && err.code === "conflict")
        setMessage({
          text: t("repohistory.changed", "The note changed meanwhile. Try again."),
          warn: true,
        });
      else fail(err);
    }
    setBusy(false);
  };

  const onRecover = async () => {
    const text = selected === null ? null : (texts.get(selected) ?? null);
    if (del === null || text === null) return;
    setBusy(true);
    try {
      const newId = ulid();
      const created = await getBackend().create(
        recoveredNoteText(text, newId, formatDateTime(Date.now())),
        {
          group: groupOfPath(del.path),
        },
      );
      await refreshNote(created.id);
      showToast(t("repohistory.recovered", "Restored as a new note. The next Sync pushes it."));
      close();
    } catch (err) {
      fail(err);
    }
    setBusy(false);
  };

  const entry = id === null ? undefined : getEntry(id);
  const chosenText = selected === null ? undefined : texts.get(selected);
  const showLine =
    data !== null &&
    entry !== undefined &&
    earlierHistoryNotInRepo(data.connectedAt, entry.created);
  const items: { sha: string; label: string; sub: string }[] =
    req?.kind === "recover"
      ? (deleted ?? []).map((d) => ({ sha: d.sha, label: d.path, sub: when(d.commit.authorDate) }))
      : (data?.commits ?? []).map((c) => ({
          sha: c.commit.sha,
          label: when(c.commit.authorDate),
          sub:
            c.path === data?.path
              ? c.commit.sha.slice(0, 7)
              : `${c.path} · ${c.commit.sha.slice(0, 7)}`,
        }));

  return (
    <dialog
      ref={ref}
      class="dialog history-dialog"
      data-testid="repohistory-dialog"
      aria-labelledby="repohistory-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      {req && (
        <div class="dialog-body">
          <h2 id="repohistory-title">
            {req.kind === "recover"
              ? t("repohistory.recoverTitle", "Notes deleted from the repository")
              : t("repohistory.title", "Repository history of “{title}”", {
                  title: entry?.title ?? "",
                })}
          </h2>
          {data !== null && data.branch === "" && (
            <p class="dialog-note" data-testid="repohistory-disconnected">
              {t(
                "repohistory.disconnected",
                "No repository is connected. Connect one in Settings > Git backup.",
              )}
            </p>
          )}
          {showLine && (
            <p class="history-hint" data-testid="repohistory-earlier">
              {t(
                "repohistory.earlier",
                "Earlier history of this note is on this device (local history) or from before git was connected; it is not in the repository.",
              )}
            </p>
          )}
          {req.kind === "note" && data?.branch !== "" && data !== null && data.path === null && (
            <p class="dialog-note" data-testid="repohistory-unsynced">
              {t("repohistory.unsynced", "This note has not been synced to the repository yet.")}
            </p>
          )}
          {req.kind === "recover" && deleted !== null && deleted.length === 0 && (
            <p class="dialog-note" data-testid="repohistory-nodeleted">
              {t(
                "repohistory.nodeleted",
                "No deleted notes in the recent history of the repository.",
              )}
            </p>
          )}
          {message && (
            <p
              class={message.warn ? "history-message history-warn" : "history-message"}
              role={message.warn ? "alert" : "status"}
              data-testid="repohistory-message"
            >
              {message.text}
            </p>
          )}
          {items.length > 0 && (
            <div class="history-main">
              <fieldset class="history-list" data-testid="repohistory-list">
                <legend>
                  {req.kind === "recover"
                    ? t("repohistory.deleted", "Deleted notes")
                    : t("repohistory.commits", "Commits")}
                </legend>
                {items.map((c, i) => (
                  <label key={`${c.sha}:${String(i)}`} class="history-item">
                    <input
                      type="radio"
                      name="repohistory-commit"
                      checked={c.sha === selected}
                      data-testid={`repohistory-item-${i}`}
                      onChange={() => setSelected(c.sha)}
                    />
                    <span class="history-when">{c.label}</span>
                    <span class="history-size">{c.sub}</span>
                  </label>
                ))}
                {(req.kind === "recover" ? deletedNext : data?.next) && (
                  <button
                    type="button"
                    class="btn btn--ghost btn--sm"
                    data-testid="repohistory-more"
                    disabled={busy}
                    onClick={() => void more()}
                  >
                    {t("repohistory.more", "Show older commits")}
                  </button>
                )}
              </fieldset>
              <div class="history-diff">
                {chosenText === undefined && selected !== null && (
                  <p class="dialog-note">{t("history.loading", "Loading…")}</p>
                )}
                {chosenText === null && (
                  <p class="dialog-note" data-testid="repohistory-removed">
                    {t("repohistory.removed", "This commit removed the note's file.")}
                  </p>
                )}
                {typeof chosenText === "string" &&
                  (req.kind === "note" && current !== null ? (
                    <DiffView key={selected} before={chosenText} after={current} />
                  ) : (
                    <pre class="repohistory-text" data-testid="repohistory-text">
                      {chosenText}
                    </pre>
                  ))}
              </div>
            </div>
          )}
          <div class="dialog-actions">
            {req.kind === "note" ? (
              <button
                type="button"
                data-testid="repohistory-restore"
                disabled={busy || typeof chosenText !== "string" || entry?.trashedAt !== null}
                onClick={() => void onRestore()}
              >
                {t("history.restore", "Restore this version")}
              </button>
            ) : (
              <button
                type="button"
                data-testid="repohistory-recover"
                disabled={busy || typeof chosenText !== "string"}
                onClick={() => void onRecover()}
              >
                {t("repohistory.recover", "Restore as a new note")}
              </button>
            )}
            <button type="button" data-testid="repohistory-close" onClick={close}>
              {t("dialog.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
