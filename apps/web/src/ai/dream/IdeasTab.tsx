// The Ideas tab: start a Dreaming run, see what it would send, and review the proposals one card at a time. There is
// deliberately no "accept all": each change is read and accepted on its own. Text is never innerHTML. The tab renders a
// `DreamView` and acts through `DreamActions`, so the panel's own window shows the same tab from its mirror (see
// protocol.ts); in the main window both are the controller itself.
import { useEffect } from "preact/hooks";
import { webHost, type DreamChange, type DreamVerifiedSource } from "@postapad/core";
import { t } from "../../i18n";
import { getPlatform } from "../../platform";
import { dreamActions, dreamView, useDreamState } from "./controller";
import type { DreamActions, DreamView } from "./protocol";
import type { DreamRecord } from "./store";
import "./dream.css";

const title = (rec: DreamRecord, id: string): string =>
  rec.titles[id.toUpperCase()] || t("sidebar.untitled", "Untitled");

function SourceView({
  rec,
  s,
  act,
}: {
  rec: DreamRecord;
  s: DreamVerifiedSource;
  act: DreamActions;
}) {
  if (s.kind === "note")
    return (
      <div class="dream-source" data-testid="dream-source">
        <button type="button" class="chat-chip" onClick={() => act.open(s.span)}>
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

function ChangeView({
  rec,
  change,
  act,
}: {
  rec: DreamRecord;
  change: DreamChange;
  act: DreamActions;
}) {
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
            <SourceView key={i} rec={rec} s={s} act={act} />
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

function Card({
  rec,
  st,
  act,
  disabled,
}: {
  rec: DreamRecord;
  st: DreamView;
  act: DreamActions;
  disabled: boolean;
}) {
  const p = rec.proposal;
  const busy = disabled || st.busy.includes(rec.fingerprint);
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
      <ChangeView rec={rec} change={p.change} act={act} />
      {p.evidence.length > 0 && p.change.action !== "add" && (
        <div class="dream-evidence">
          {p.evidence.map((e, i) => (
            <button
              key={i}
              type="button"
              class="chat-chip"
              title={e.quote}
              onClick={() => act.open(e)}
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
              onClick={() => act.card("undo", rec.fingerprint)}
            >
              {t("ai.dream.undo", "Undo")}
            </button>
            <button
              type="button"
              class="btn btn--sm btn--ghost"
              disabled={busy}
              onClick={() => act.card("dismiss", rec.fingerprint)}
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
              onClick={() => act.card("accept", rec.fingerprint)}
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
              onClick={() => act.card("reject", rec.fingerprint)}
            >
              {t("ai.dream.reject", "Reject")}
            </button>
            <button
              type="button"
              class="btn btn--sm btn--ghost"
              disabled={busy}
              data-testid="dream-not-again"
              onClick={() => act.card("not-again", rec.fingerprint)}
            >
              {t("ai.dream.notAgain", "Not again")}
            </button>
          </>
        )}
      </footer>
    </article>
  );
}

function ScopeSelect({ st, act }: { st: DreamView; act: DreamActions }) {
  const s = st.options.scope;
  const { groups, labels } = st;
  const setDreamOptions = (patch: Partial<DreamView["options"]>): void =>
    act.setOptions({ ...st.options, ...patch });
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

function Controls({ st, act, disabled }: { st: DreamView; act: DreamActions; disabled: boolean }) {
  const busy = disabled || st.phase === "preparing" || st.phase === "running";
  const setDreamOptions = (patch: Partial<DreamView["options"]>): void =>
    act.setOptions({ ...st.options, ...patch });
  return (
    <section class="dream-controls" data-testid="dream-controls">
      <p class="dream-intro">
        {t(
          "ai.dream.intro",
          "Dreaming looks through your notes when you ask and suggests a few small changes. Nothing is changed until you accept it.",
        )}
      </p>
      <ScopeSelect st={st} act={act} />
      <label class="dream-check">
        <input
          type="checkbox"
          data-testid="dream-additions"
          disabled={disabled}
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
            disabled={disabled}
            checked={st.options.useWeb}
            onChange={(e) => setDreamOptions({ useWeb: e.currentTarget.checked })}
          />{" "}
          {t("ai.dream.web", "Use the web")}
        </label>
      )}
      {st.phase === "preview" && st.preview ? (
        <div class="dream-preview" data-testid="dream-preview">
          <p>
            {t(
              "ai.dream.preview",
              "{notes} notes, about {chars} characters, {requests} checks → {target}",
              {
                notes: String(st.preview.notes),
                chars: String(st.preview.chars),
                requests: String(st.preview.requests),
                target: st.target ? `${st.target.name} / ${st.target.model}` : "",
              },
            )}
          </p>
          {st.preview.capped && (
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
            disabled={disabled}
            onClick={() => act.run()}
          >
            {t("ai.dream.run", "Run")}
          </button>{" "}
          <button
            type="button"
            class="btn btn--sm"
            data-testid="dream-cancel"
            disabled={disabled}
            onClick={() => act.cancelPreview()}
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
            disabled={disabled}
            onClick={() => act.stop()}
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
          onClick={() => act.prepare()}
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
          <button
            type="button"
            class="btn btn--sm btn--ghost"
            disabled={disabled}
            onClick={() => act.closeReport()}
          >
            {t("ai.dream.ok", "OK")}
          </button>
        </p>
      )}
    </section>
  );
}

/** The Ideas tab for a view and its actions; `disabled` while the panel window waits for the main window. */
export function IdeasTab({
  view,
  act,
  disabled = false,
}: {
  view: DreamView;
  act: DreamActions;
  disabled?: boolean;
}) {
  return (
    <div class="dream" data-testid="dream-tab" role="tabpanel" aria-labelledby="ai-tab-ideas">
      <Controls st={view} act={act} disabled={disabled} />
      {view.loaded && view.records.length === 0 && view.phase !== "running" && (
        <p class="dream-empty">{t("ai.dream.empty", "No ideas waiting.")}</p>
      )}
      <div class="dream-list">
        {view.records.map((rec) => (
          <Card key={rec.fingerprint} rec={rec} st={view} act={act} disabled={disabled} />
        ))}
      </div>
    </div>
  );
}

/** The Ideas tab of the docked panel: this window's controller. */
export function DockedIdeasTab() {
  const st = useDreamState();
  useEffect(() => dreamActions.start(), []);
  return <IdeasTab view={dreamView(st)} act={dreamActions} />;
}
