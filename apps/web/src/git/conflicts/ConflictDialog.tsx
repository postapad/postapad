// The conflict view: the local version (the `Conflict:` note) against the remote one (the original note), changed
// lines highlighted, one choice per changed region. Actions: keep remote, keep local, keep both (default), or use the
// hand-made result. Resolving writes through the storage with the revs that were shown; nothing is pushed until Sync.
import { diffLines, displayTitle, parseNote } from "@postapad/core";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { t, useLang } from "../../i18n";
import { getEntry } from "../../notes/store";
import { showToast } from "../../shell/toast";
import { Line } from "../../revisions/DiffView";
import "../../revisions/history.css";
import "./conflicts.css";
import { buildResult, segments, type HunkChoice, type Segment } from "./model";
import { onConflictRequest, type ConflictRequest } from "./request";
import {
  loadConflict,
  originalCandidates,
  resolveKeepBoth,
  resolveWithText,
  type ConflictTexts,
  type ResolveResult,
} from "./resolve";

const CONTEXT = 3;

function Same({ lines }: { lines: readonly string[] }) {
  const row = (l: string, i: number) => <Line key={i} line={{ kind: "same", text: l }} />;
  if (lines.length <= CONTEXT * 2 + 2) return <>{lines.map(row)}</>;
  return (
    <>
      {lines.slice(0, CONTEXT).map(row)}
      <details class="conflict-fold">
        <summary>
          {t("conflict.fold", "Show {count} unchanged lines", {
            count: lines.length - CONTEXT * 2,
          })}
        </summary>
        {lines.slice(CONTEXT, lines.length - CONTEXT).map(row)}
      </details>
      {lines.slice(lines.length - CONTEXT).map(row)}
    </>
  );
}

function Hunk({
  index,
  seg,
  choice,
  onChoose,
}: {
  index: number;
  seg: Extract<Segment, { kind: "hunk" }>;
  choice: HunkChoice;
  onChoose: (c: HunkChoice) => void;
}) {
  const opt = (c: HunkChoice, label: string) => (
    <label class="conflict-opt">
      <input
        type="radio"
        name={`hunk-${index}`}
        checked={choice === c}
        data-testid={`conflict-hunk-${index}-${c}`}
        onChange={() => onChoose(c)}
      />
      {label}
    </label>
  );
  return (
    <div class="conflict-hunk" data-testid={`conflict-hunk-${index}`}>
      <div class="conflict-hunk-choice" role="radiogroup">
        {opt("remote", t("conflict.hunk.remote", "Remote"))}
        {opt("local", t("conflict.hunk.local", "Local"))}
        {opt("both", t("conflict.hunk.both", "Both"))}
      </div>
      {seg.remote.map((l, i) => (
        <Line key={`r${i}`} line={{ kind: "del", text: l }} />
      ))}
      {seg.local.map((l, i) => (
        <Line key={`l${i}`} line={{ kind: "add", text: l }} />
      ))}
    </div>
  );
}

function failureText(r: Extract<ResolveResult, { ok: false }>): string {
  return r.reason === "changed"
    ? t(
        "conflict.changed",
        "One of the notes changed meanwhile. Review the new differences and choose again.",
      )
    : t("conflict.failed", "The conflict could not be resolved. Nothing was changed.");
}

export function ConflictDialog() {
  useLang();
  const [req, setReq] = useState<ConflictRequest | null>(null);
  const [candidates, setCandidates] = useState<string[]>([]);
  const [originalId, setOriginalId] = useState<string | null>(null);
  const [texts, setTexts] = useState<ConflictTexts | null>(null);
  const [choices, setChoices] = useState<ReadonlyMap<number, HunkChoice>>(new Map());
  const [manual, setManual] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLElement | null>(null);

  useEffect(() => {
    onConflictRequest((r) => {
      opener.current = r.opener;
      const c = originalCandidates(r.conflictId);
      setCandidates(c);
      setOriginalId(c.length === 1 ? c[0]! : null);
      setTexts(null);
      setChoices(new Map());
      setManual(null);
      setMessage(null);
      setReq(r);
    });
    return () => onConflictRequest(null);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (req && !el.open) el.showModal();
    if (!req && el.open) {
      el.close();
      opener.current?.focus();
      opener.current = null;
    }
  }, [req]);

  useEffect(() => {
    if (!req || originalId === null) return;
    let alive = true;
    loadConflict(req.conflictId, originalId).then(
      (x) => alive && setTexts(x),
      (err: unknown) => {
        console.warn("could not read the conflict", err);
        if (alive) setMessage(t("conflict.loadFailed", "The notes could not be read."));
      },
    );
    return () => {
      alive = false;
    };
  }, [req, originalId, version]);

  const segs = useMemo(() => (texts ? segments(texts.remoteText, texts.localText) : []), [texts]);
  const built = useMemo(() => buildResult(segs, choices), [segs, choices]);
  const result = manual ?? built;
  const hunks = segs.filter((s) => s.kind === "hunk").length;
  const stats = texts ? diffLines(texts.remoteText, texts.localText) : null;
  const title = req ? (getEntry(req.conflictId)?.title ?? "") : "";

  const close = () => setReq(null);
  const done = (text: string) => {
    showToast(text);
    close();
  };
  const finish = async (run: () => Promise<ResolveResult>, okText: string) => {
    setBusy(true);
    setMessage(null);
    const r = await run();
    setBusy(false);
    if (r.ok) {
      done(okText);
      return;
    }
    setMessage(failureText(r));
    if (r.reason === "changed") {
      setChoices(new Map());
      setManual(null);
      setVersion((n) => n + 1);
    }
  };
  const pushNext = t("conflict.pushNext", "The next Sync will push the result.");
  const onRemote = () =>
    texts &&
    originalId &&
    finish(
      () => resolveWithText(req!.conflictId, originalId, texts, texts.remoteText),
      t("conflict.done.remote", "Kept the remote version. {next}", { next: pushNext }),
    );
  const onLocal = () =>
    texts &&
    originalId &&
    finish(
      () => resolveWithText(req!.conflictId, originalId, texts, texts.localText),
      t("conflict.done.local", "Kept the local version. {next}", { next: pushNext }),
    );
  const onBoth = () =>
    finish(
      () => resolveKeepBoth(req!.conflictId, texts),
      t("conflict.done.both", "Kept both notes. {next}", { next: pushNext }),
    );
  const onMerged = () =>
    texts &&
    originalId &&
    finish(
      () => resolveWithText(req!.conflictId, originalId, texts, result),
      t("conflict.done.merged", "Saved your merged result. {next}", { next: pushNext }),
    );

  const origTitle = originalId
    ? (getEntry(originalId)?.title ?? displayTitle(parseNote(texts?.remoteText ?? "")))
    : "";

  return (
    <dialog
      ref={ref}
      class="dialog history-dialog conflict-dialog"
      data-testid="conflict-dialog"
      aria-labelledby="conflict-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      {req && (
        <div class="dialog-body">
          <h2 id="conflict-title">{t("conflict.title", "Resolve “{title}”", { title })}</h2>
          <p class="dialog-note">
            {t(
              "conflict.intro",
              "Both versions of this note were changed on two devices. The remote version stayed in the original note; your local version is this Conflict note. Nothing is deleted: the Conflict note you do not keep goes to the Trash.",
            )}
          </p>
          {candidates.length !== 1 && (
            <label class="conflict-pick">
              {candidates.length === 0
                ? t(
                    "conflict.noOriginal",
                    "The original note was not found. You can still keep this note as it is.",
                  )
                : t("conflict.pick", "Which note is the original?")}{" "}
              {candidates.length > 1 && (
                <select
                  data-testid="conflict-original"
                  value={originalId ?? ""}
                  onChange={(e) => setOriginalId(e.currentTarget.value || null)}
                >
                  <option value="">{t("conflict.pick.none", "Choose…")}</option>
                  {candidates.map((c) => (
                    <option key={c} value={c}>
                      {getEntry(c)?.title ?? c}
                    </option>
                  ))}
                </select>
              )}
            </label>
          )}
          {message && (
            <p class="history-message history-warn" role="alert" data-testid="conflict-message">
              {message}
            </p>
          )}
          {texts && (
            <>
              <p class="diff-stats" data-testid="conflict-stats">
                {t(
                  "conflict.legend",
                  "Red lines are the remote version of “{title}”, green lines are your local version. {added} lines added, {removed} lines removed.",
                  { title: origTitle, added: stats?.added ?? 0, removed: stats?.removed ?? 0 },
                )}
              </p>
              {hunks === 0 ? (
                <p class="diff-empty" data-testid="conflict-same">
                  {t("conflict.same", "The two versions have the same text.")}
                </p>
              ) : (
                <div class="diff-lines conflict-diff" data-testid="conflict-diff">
                  {segs.map((s, i) =>
                    s.kind === "same" ? (
                      <Same key={i} lines={s.lines} />
                    ) : (
                      <Hunk
                        key={i}
                        index={i}
                        seg={s}
                        choice={choices.get(i) ?? "both"}
                        onChoose={(c) => {
                          setManual(null);
                          setChoices(new Map(choices).set(i, c));
                        }}
                      />
                    ),
                  )}
                </div>
              )}
              <label class="conflict-result">
                {t("conflict.result", "Result of a hand merge (you can edit it)")}
                <textarea
                  data-testid="conflict-result"
                  rows={8}
                  value={result}
                  spellcheck={false}
                  onInput={(e) => setManual(e.currentTarget.value)}
                />
              </label>
            </>
          )}
          <div class="dialog-actions conflict-actions">
            <button
              type="button"
              data-testid="conflict-keep-remote"
              disabled={busy || !texts}
              onClick={() => void onRemote()}
            >
              {t("conflict.keepRemote", "Keep remote")}
            </button>
            <button
              type="button"
              data-testid="conflict-keep-local"
              disabled={busy || !texts}
              onClick={() => void onLocal()}
            >
              {t("conflict.keepLocal", "Keep local")}
            </button>
            <button
              type="button"
              class="btn--primary"
              data-testid="conflict-keep-both"
              disabled={busy}
              onClick={() => void onBoth()}
            >
              {t("conflict.keepBoth", "Keep both (default)")}
            </button>
            <button
              type="button"
              data-testid="conflict-merge"
              disabled={busy || !texts}
              onClick={() => void onMerged()}
            >
              {t("conflict.merge", "Use the merged result")}
            </button>
            <button type="button" data-testid="conflict-close" onClick={close}>
              {t("dialog.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
