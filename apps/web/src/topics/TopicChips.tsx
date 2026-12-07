// Sidebar topic chips: every topic in use with its note count. A chip filters the list by the topic; its
// "Merge topics..." button renames that topic to another one across all notes, after a confirmation that lists
// the notes that will change.
import { topicKey, suggestTopics } from "@postapad/core";
import { useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { Icon } from "../icons/Icon";
import { canWrite, setQuery } from "../notes/store";
import { useNotes } from "../notes/useNotes";
import { showToast } from "../shell/toast";
import { FormDialog } from "../sidebar/dialogs";
import { mergeTopics, notesWithTopic, topicsInUse } from "./topics";
import "./topics.css";

const SHOWN_NOTES = 12;
const quoted = (label: string): string =>
  /[\s"]/.test(label) ? `"${label.replace(/"/g, "")}"` : label;

export function TopicChips() {
  useLang();
  useNotes(); // re-render on every change of the notes
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState<string | null>(null);
  const [into, setInto] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const topics = topicsInUse();
  if (topics.length === 0) return null;

  const close = () => {
    setFrom(null);
    setError(null);
  };
  const affected = from !== null ? notesWithTopic(from) : [];
  const fromLabel =
    from !== null ? (topics.find((x) => x.key === topicKey(from))?.label ?? from) : "";
  const choices =
    from === null
      ? []
      : suggestTopics(into, topics, { exclude: new Set([topicKey(from)]), limit: 6 });
  const same = from !== null && topicKey(into) === topicKey(from);
  const submit = () => {
    if (from === null || busy) return;
    if (topicKey(into) === "" || same) {
      setError(t("topics.merge.invalid", "Choose a different topic to merge into."));
      return;
    }
    setBusy(true);
    setError(null);
    mergeTopics(from, into.trim()).then(
      (r) => {
        setBusy(false);
        if (r.failed.length > 0) {
          setError(
            t("topics.merge.partial", "{n} notes could not be changed and keep the old topic.", {
              n: r.failed.length,
            }),
          );
        } else close();
        if (r.merged > 0)
          showToast(t("topics.merge.done", "Merged topics in {n} notes.", { n: r.merged }), {
            label: t("toast.undo", "Undo"),
            run: () =>
              void r.undo().catch((err: unknown) => console.warn("topic undo failed", err)),
          });
      },
      (err: unknown) => {
        console.warn("topic merge failed", err);
        setBusy(false);
        setError(t("topics.merge.error", "The topics could not be merged. Nothing was lost."));
      },
    );
  };

  return (
    <div class="topic-chips" data-testid="topic-chips">
      <button
        type="button"
        class="view-tab topic-chips-toggle"
        data-testid="topic-chips-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="chevron" size="sm" class="topic-chevron" /> {t("topics.heading", "Topics")}{" "}
        <span class="view-count">{topics.length}</span>
      </button>
      {open && (
        <ul class="topic-chip-list">
          {topics.map((x) => (
            <li class="topic-chip" key={x.key} data-testid="topic-chip">
              <button
                type="button"
                class="topic-chip-label"
                title={t("topics.filter", "Show notes with this topic")}
                onClick={() => setQuery(`topic:${quoted(x.label)}`)}
              >
                {x.label} <span class="view-count">{x.count}</span>
              </button>
              <button
                type="button"
                class="topic-chip-merge"
                data-testid="topic-merge"
                aria-label={t("topics.merge.action", "Merge topics…") + ` (${x.label})`}
                title={t("topics.merge.action", "Merge topics…")}
                aria-disabled={!canWrite()}
                onClick={() => {
                  if (!canWrite()) return;
                  setInto("");
                  setError(null);
                  setFrom(x.label);
                }}
              >
                ⇢
              </button>
            </li>
          ))}
        </ul>
      )}
      <FormDialog
        open={from !== null}
        testid="topic-merge-dialog"
        title={t("topics.merge.title", "Merge topics")}
        confirm={t("topics.merge.confirm", "Merge")}
        error={error}
        onCancel={close}
        onSubmit={submit}
      >
        <p>
          {t("topics.merge.from", 'Rename "{from}" to the topic below in every note.', {
            from: fromLabel,
          })}
        </p>
        <label class="group-field">
          <span>{t("topics.merge.into", "Merge into")}</span>
          <input
            type="text"
            class="field"
            data-testid="topic-merge-into"
            autocomplete="off"
            spellcheck={false}
            value={into}
            onInput={(e) => setInto(e.currentTarget.value)}
          />
        </label>
        {choices.length > 0 && (
          <ul class="topic-merge-choices">
            {choices.map((c) => (
              <li key={c.key}>
                <button
                  type="button"
                  class="view-tab"
                  data-testid="topic-merge-choice"
                  onClick={() => setInto(c.label)}
                >
                  {c.label} <span class="view-count">{c.count}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <p data-testid="topic-merge-affected-count">
          {t("topics.merge.affected", "{n} notes will change:", { n: affected.length })}
        </p>
        <ul class="topic-merge-notes" data-testid="topic-merge-notes">
          {affected.slice(0, SHOWN_NOTES).map((e) => (
            <li key={e.id}>{e.untitled ? t("sidebar.untitled", "Untitled") : e.title}</li>
          ))}
          {affected.length > SHOWN_NOTES && (
            <li>{t("topics.merge.more", "and {n} more", { n: affected.length - SHOWN_NOTES })}</li>
          )}
        </ul>
      </FormDialog>
    </div>
  );
}
