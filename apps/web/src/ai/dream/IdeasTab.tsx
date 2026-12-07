// The Ideas tab: start a Dreaming run, see what it would send, and review the proposals one card at a time. There is
// deliberately no "accept all": each change is read and accepted on its own. Text is never innerHTML.
import { useEffect, useState } from "preact/hooks";
import {
  noteBody,
  webHost,
  type DreamChange,
  type DreamSpan,
  type DreamVerifiedSource,
} from "@postapad/core";
import { t } from "../../i18n";
import { requestReveal } from "../../editor/reveal";
import { getText, openNote } from "../../notes/store";
import { getPlatform } from "../../platform";
import { bodyToView } from "../chat/host";
import {
  acceptDreamCard,
  cancelDreamPreview,
  cancelDreamRun,
  closeDreamReport,
  dismissDreamCard,
  dreamGroups,
  dreamLabels,
  loadDream,
  notAgainDreamCard,
  prepareDreamRun,
  rejectDreamCard,
  setDreamOptions,
  startDreamRun,
  undoDreamCard,
  useDreamState,
  type DreamViewState,
} from "./controller";
import type { DreamRecord } from "./store";
import "./dream.css";

const title = (rec: DreamRecord, id: string): string =>
  rec.titles[id.toUpperCase()] || t("sidebar.untitled", "Untitled");

async function openAt(span: DreamSpan): Promise<void> {
  const id = span.noteId.toUpperCase();
  try {
    const body = noteBody((await getText(id)).text);
    requestReveal({
      id,
      line: 0,
      range: { from: bodyToView(body, span.from), to: bodyToView(body, span.to) },
    });
  } catch {
    // The note is gone: opening it below says so.
  }
  await openNote(id);
}

function SourceView({ rec, s }: { rec: DreamRecord; s: DreamVerifiedSource }) {
  if (s.kind === "note")
    return (
      <div class="dream-source" data-testid="dream-source">
        <button type="button" class="chat-chip" onClick={() => void openAt(s.span)}>
          {title(rec, s.span.noteId)}
        </button>
        <q>{s.span.quote}</q>
      </div>
    );
  return (
    <div class="dream-source" data-testid="dream-source">
      <a
        class="chat-chip"
        href={s.url}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => {
          e.preventDefault();
          void getPlatform().openExternal(s.url);
        }}
      >
        {webHost(s.url)} · {s.title}
      </a>
      <q>{s.quote}</q>
      <span class="dream-url">{s.url}</span>
    </div>
  );
}

function ChangeView({ rec, change }: { rec: DreamRecord; change: DreamChange }) {
  switch (change.action) {
    case "link":
      return (
        <p>
          {t("ai.dream.link", "Link “{anchor}” in {from} to {to}.", {
            anchor: change.anchor,
            from: title(rec, change.from),
            to: title(rec, change.to),
          })}
        </p>
      );
    case "merge":
      return (
        <>
          <p>
            {t(
              "ai.dream.merge",
              "Add {n} line(s) from {from} to {into}, then move {from} to the trash.",
              {
                n: String(change.lines.length),
                from: title(rec, change.from),
                into: title(rec, change.into),
              },
            )}
          </p>
          {change.lines.length > 0 && (
            <pre class="dream-diff dream-diff--add">{change.lines.join("\n")}</pre>
          )}
        </>
      );
    case "label":
      return (
        <p>
          {t("ai.dream.label", "Add the label [{label}] to {note}.", {
            label: change.label,
            note: title(rec, change.note),
          })}
        </p>
      );
    case "group":
      return (
        <p>
          {t("ai.dream.group", "Move {note} from “{from}” to “{to}”.", {
            note: title(rec, change.note),
            from: change.from || t("ai.dream.noGroup", "no group"),
            to: change.to,
          })}
        </p>
      );
    case "tidy":
      return (
        <>
          <p>
            {t("ai.dream.tidy", "Tidy the formatting in {note} (same words).", {
              note: title(rec, change.note),
            })}
          </p>
          <pre class="dream-diff dream-diff--del">{change.old}</pre>
          <pre class="dream-diff dream-diff--add">{change.new}</pre>
        </>
      );
    case "remind":
      return (
        <p>
          {t("ai.dream.remind", "Still open in {note}:", { note: title(rec, change.note) })}{" "}
          <q>{change.item.quote}</q>
        </p>
      );
    case "add":
      return (
        <>
          <p>{t("ai.dream.add", "Add to {note}:", { note: title(rec, change.note) })}</p>
          <pre class="dream-diff dream-diff--add">{change.text}</pre>
          {change.sources.map((s, i) => (
            <SourceView key={i} rec={rec} s={s} />
          ))}
        </>
      );
  }
}

const NOTICE_TEXT = (n: string): string =>
  n === "stale" || n === "gone"
    ? t("ai.dream.stale", "A note changed since this idea was made. Run Dreaming again.")
    : n === "changed"
      ? t("ai.dream.undoChanged", "The note changed since. Open its history to go back.")
      : t("ai.dream.cardFailed", "That did not work. Nothing was changed.");

function Card({ rec, st }: { rec: DreamRecord; st: DreamViewState }) {
  const p = rec.proposal;
  const busy = st.busy.has(rec.fingerprint);
  const notice = st.notices[rec.fingerprint];
  const accepted = rec.state === "accepted";
  const kind = (): string => {
    switch (p.change.action) {
      case "link":
        return t("ai.dream.kind.link", "Connect notes");
      case "merge":
        return t("ai.dream.kind.merge", "Merge duplicates");
      case "label":
        return t("ai.dream.kind.label", "Add a label");
      case "group":
        return t("ai.dream.kind.group", "Move to a group");
      case "tidy":
        return t("ai.dream.kind.tidy", "Tidy");
      case "remind":
        return t("ai.dream.kind.remind", "Unfinished");
      case "add":
        return t("ai.dream.kind.add", "New information");
    }
  };
  return (
    <article
      class="dream-card"
      data-testid="dream-card"
      data-action={p.change.action}
      data-state={rec.state}
    >
      <header class="dream-card-head">
        <strong>{kind()}</strong>
        {p.addition && (
          <span class="dream-badge" data-testid="dream-badge-new">
            {t("ai.dream.newInfo", "New information")}
          </span>
        )}
      </header>
      {p.why !== "" && <p class="dream-why">{p.why}</p>}
      <ChangeView rec={rec} change={p.change} />
      {p.evidence.length > 0 && p.change.action !== "add" && (
        <div class="dream-evidence">
          {p.evidence.map((e, i) => (
            <button
              key={i}
              type="button"
              class="chat-chip"
              title={e.quote}
              onClick={() => void openAt(e)}
            >
              {title(rec, e.noteId)}: “{e.quote.length > 40 ? `${e.quote.slice(0, 40)}…` : e.quote}”
            </button>
          ))}
        </div>
      )}
      {notice && (
        <p class="dream-notice" role="status" data-testid="dream-notice">
          {NOTICE_TEXT(notice)}
        </p>
      )}
      <footer class="dream-actions">
        {accepted ? (
          <>
            <span class="dream-done">{t("ai.dream.accepted", "Done.")}</span>
            <button
              type="button"
              class="btn btn--sm"
              disabled={busy}
              data-testid="dream-undo"
              onClick={() => void undoDreamCard(rec.fingerprint)}
            >
              {t("ai.dream.undo", "Undo")}
            </button>
            <button
              type="button"
              class="btn btn--sm btn--ghost"
              disabled={busy}
              onClick={() => void dismissDreamCard(rec.fingerprint)}
            >
              {t("ai.dream.dismiss", "Dismiss")}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              class="btn btn--sm btn--primary"
              disabled={busy}
              data-testid="dream-accept"
              onClick={() => void acceptDreamCard(rec.fingerprint)}
            >
              {p.change.action === "remind"
                ? t("ai.dream.gotIt", "Got it")
                : t("ai.dream.accept", "Accept")}
            </button>
            <button
              type="button"
              class="btn btn--sm"
              disabled={busy}
              data-testid="dream-reject"
              onClick={() => void rejectDreamCard(rec.fingerprint)}
            >
              {t("ai.dream.reject", "Reject")}
            </button>
            <button
              type="button"
              class="btn btn--sm btn--ghost"
              disabled={busy}
              data-testid="dream-not-again"
              onClick={() => void notAgainDreamCard(rec.fingerprint)}
            >
              {t("ai.dream.notAgain", "Not again")}
            </button>
          </>
        )}
      </footer>
    </article>
  );
}

function ScopeSelect({ st }: { st: DreamViewState }) {
  const s = st.options.scope;
  const groups = dreamGroups();
  const labels = dreamLabels();
  const kind = s.kind;
  return (
    <div class="dream-scope">
      <label>
        {t("ai.dream.scope", "Look at")}{" "}
        <select
          data-testid="dream-scope"
          value={kind}
          onChange={(e) => {
            const k = e.currentTarget.value;
            setDreamOptions({
              scope:
                k === "group"
                  ? { kind: "group", group: groups[0] ?? "" }
                  : k === "label"
                    ? { kind: "label", label: labels[0] ?? "" }
                    : k === "changed"
                      ? { kind: "changed" }
                      : { kind: "all" },
            });
          }}
        >
          <option value="all">{t("ai.dream.scope.all", "All notes")}</option>
          <option value="group" disabled={groups.length === 0}>
            {t("ai.dream.scope.group", "A group")}
          </option>
          <option value="label" disabled={labels.length === 0}>
            {t("ai.dream.scope.label", "A label")}
          </option>
          <option value="changed">
            {t("ai.dream.scope.changed", "Changed since the last time")}
          </option>
        </select>
      </label>
      {s.kind === "group" && (
        <select
          aria-label={t("ai.dream.scope.group", "A group")}
          value={s.group}
          onChange={(e) =>
            setDreamOptions({ scope: { kind: "group", group: e.currentTarget.value } })
          }
        >
          {groups.map((g) => (
            <option key={g} value={g}>
              {g}
            </option>
          ))}
        </select>
      )}
      {s.kind === "label" && (
        <select
          aria-label={t("ai.dream.scope.label", "A label")}
          value={s.label}
          onChange={(e) =>
            setDreamOptions({ scope: { kind: "label", label: e.currentTarget.value } })
          }
        >
          {labels.map((l) => (
            <option key={l} value={l}>
              [{l}]
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

function Controls({ st }: { st: DreamViewState }) {
  const busy = st.phase === "preparing" || st.phase === "running";
  return (
    <section class="dream-controls" data-testid="dream-controls">
      <p class="dream-intro">
        {t(
          "ai.dream.intro",
          "Dreaming looks through your notes when you ask and suggests a few small changes. Nothing is changed until you accept it.",
        )}
      </p>
      <ScopeSelect st={st} />
      <label class="dream-check">
        <input
          type="checkbox"
          data-testid="dream-additions"
          checked={st.options.allowAdditions}
          onChange={(e) => setDreamOptions({ allowAdditions: e.currentTarget.checked })}
        />{" "}
        {t("ai.dream.additions", "Include new information (with sources)")}
      </label>
      {st.webAvailable && (
        <label class="dream-check">
          <input
            type="checkbox"
            data-testid="dream-web"
            checked={st.options.useWeb}
            onChange={(e) => setDreamOptions({ useWeb: e.currentTarget.checked })}
          />{" "}
          {t("ai.dream.web", "Use the web")}
        </label>
      )}
      {st.phase === "preview" && st.plan ? (
        <div class="dream-preview" data-testid="dream-preview">
          <p>
            {t(
              "ai.dream.preview",
              "{notes} notes, about {chars} characters, {requests} checks → {target}",
              {
                notes: String(st.plan.preview.notes),
                chars: String(st.plan.preview.chars),
                requests: String(st.plan.preview.requests),
                target: st.target ? `${st.target.name} / ${st.target.model}` : "",
              },
            )}
          </p>
          {st.plan.preview.capped && (
            <p class="dream-note">
              {t(
                "ai.dream.capped",
                "There was more to look at; this run takes the strongest leads.",
              )}
            </p>
          )}
          <button
            type="button"
            class="btn btn--sm btn--primary"
            data-testid="dream-run"
            onClick={() => void startDreamRun()}
          >
            {t("ai.dream.run", "Run")}
          </button>{" "}
          <button
            type="button"
            class="btn btn--sm"
            data-testid="dream-cancel"
            onClick={cancelDreamPreview}
          >
            {t("ai.dream.cancel", "Cancel")}
          </button>
        </div>
      ) : st.phase === "running" ? (
        <div data-testid="dream-running">
          <p>
            {t("ai.dream.running", "Looking… {done} of {total}", {
              done: String(st.progress?.done ?? 0),
              total: String(st.progress?.total ?? 0),
            })}
          </p>
          <button
            type="button"
            class="btn btn--sm"
            data-testid="dream-stop"
            onClick={cancelDreamRun}
          >
            {t("ai.dream.stop", "Stop")}
          </button>
        </div>
      ) : (
        <button
          type="button"
          class="btn btn--sm btn--primary"
          disabled={busy}
          data-testid="dream-start"
          onClick={() => void prepareDreamRun()}
        >
          {t("ai.dream.start", "Look for ideas")}
        </button>
      )}
      {st.error && (
        <p class="dream-notice" role="alert" data-testid="dream-error">
          {st.error}
        </p>
      )}
      {st.phase === "done" && st.report && (
        <p class="dream-report" data-testid="dream-report">
          {t(
            "ai.dream.report",
            "Done: {kept} ideas kept, {over} more left out, {dropped} could not be checked.",
            {
              kept: String(st.report.kept),
              over: String(st.report.overCap),
              dropped: String(Object.values(st.report.dropped).reduce((a, b) => a + b, 0)),
            },
          )}{" "}
          <button type="button" class="btn btn--sm btn--ghost" onClick={closeDreamReport}>
            {t("ai.dream.ok", "OK")}
          </button>
        </p>
      )}
    </section>
  );
}

export function IdeasTab() {
  const st = useDreamState();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    void loadDream().finally(() => setReady(true));
  }, []);
  return (
    <div class="dream" data-testid="dream-tab" role="tabpanel" aria-labelledby="ai-tab-ideas">
      <Controls st={st} />
      {ready && st.records.length === 0 && st.phase !== "running" && (
        <p class="dream-empty">{t("ai.dream.empty", "No ideas waiting.")}</p>
      )}
      <div class="dream-list">
        {st.records.map((rec) => (
          <Card key={rec.fingerprint} rec={rec} st={st} />
        ))}
      </div>
    </div>
  );
}
