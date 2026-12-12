// The "Split into notes" dialog: pick the heading level and the parts, choose embed (show inline) or link, confirm.
// Nothing is written until the confirm button; Cancel or Escape leaves the note as it is.
import { useEffect, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { saveNow } from "../editor/save-now";
import { FormDialog } from "../sidebar/dialogs";
import { showToast } from "../shell/toast";
import { planSplit } from "../views/split/plan";
import { readNote } from "./store";
import {
  applyRepoint,
  runSplit,
  type RepointPlan,
  type SplitMode,
  type SplitWhere,
} from "./split-command";

interface Shown {
  id: string;
  text: string;
  rev: string;
}

let shown: Shown | null = null;
const listeners = new Set<() => void>();
const setShown = (s: Shown | null): void => {
  shown = s;
  listeners.forEach((fn) => fn());
};

let repoint: RepointPlan | null = null;
const repointListeners = new Set<() => void>();
const setRepoint = (p: RepointPlan | null): void => {
  repoint = p;
  repointListeners.forEach((fn) => fn());
};

/** Reads the open note (after its pending text is saved) and opens the dialog, or says why it cannot. */
export async function requestSplit(id: string): Promise<void> {
  await saveNow();
  const rec = await readNote(id);
  if (!rec) return;
  if (planSplit(rec.text).candidates.length === 0) {
    showToast(t("split.noHeadings", "This note has no headings to split at."));
    return;
  }
  setShown({ id, text: rec.text, rev: rec.rev });
}

/** The first line of a part that is not its heading, shortened. */
function preview(text: string): string {
  const line = text
    .split("\n")
    .slice(1)
    .map((l) => l.trim())
    .find((l) => l !== "");
  return line === undefined ? "" : line.length > 70 ? `${line.slice(0, 70)}…` : line;
}

export function SplitNoteDialog() {
  useLang();
  const [, bump] = useState(0);
  const [busy, setBusy] = useState(false);
  const [level, setLevel] = useState(0);
  const [off, setOff] = useState<ReadonlySet<number>>(new Set());
  const [mode, setMode] = useState<SplitMode>("inline");
  const [where, setWhere] = useState<SplitWhere>("same");
  const [topics, setTopics] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const fn = () => {
      setLevel(0);
      setOff(new Set());
      setMode("inline");
      setWhere("same");
      setTopics(false);
      setError(null);
      bump((n) => n + 1);
    };
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  const s = shown;
  const plan = s ? planSplit(s.text, level) : null;
  const picked = plan ? plan.candidates.filter((i) => !off.has(i)) : [];
  const submit = async (): Promise<void> => {
    if (!s || busy || picked.length === 0) return;
    setBusy(true);
    const r = await runSplit({
      id: s.id,
      text: s.text,
      rev: s.rev,
      level: plan!.level,
      picked,
      mode,
      where,
      topics,
    });
    setBusy(false);
    if (r.ok) {
      setShown(null);
      if (r.repoint) setRepoint(r.repoint);
      return;
    }
    if (r.reason === "kept") {
      setShown(null);
      return;
    }
    setError(
      r.reason === "nothing"
        ? t("split.noParts", "Pick at least one part.")
        : t(
            "split.failed.note",
            "The note could not be split. The new notes were moved to the Trash and this note is unchanged.",
          ),
    );
  };
  return (
    <FormDialog
      open={s !== null}
      testid="split-note-dialog"
      title={t("split.dialog.title", "Split into notes")}
      confirm={t("split.dialog.confirm", "Split")}
      confirmDisabled={busy || picked.length === 0}
      error={error}
      onCancel={() => setShown(null)}
      onSubmit={() => void submit()}
    >
      {plan && (
        <>
          <p class="dialog-note">
            {t(
              "split.dialog.note",
              "Each checked part becomes a note of its own, in the same group. This note keeps a line for each one.",
            )}
          </p>
          <label class="dialog-row">
            {t("split.dialog.level", "Split at")}{" "}
            <select
              data-testid="split-level"
              value={plan.level}
              onChange={(e) => {
                setLevel(Number((e.target as HTMLSelectElement).value));
                setOff(new Set());
              }}
            >
              {plan.levels.map((l) => (
                <option key={l} value={l}>
                  {t("split.dialog.heading", "Heading {n}", { n: l })}
                </option>
              ))}
            </select>
          </label>
          <ul class="linktexts-list" data-testid="split-parts">
            {plan.candidates.map((i) => {
              const p = plan.parts[i]!;
              return (
                <li key={i}>
                  <label>
                    <input
                      type="checkbox"
                      data-testid="split-part"
                      checked={!off.has(i)}
                      onChange={(e) => {
                        const next = new Set(off);
                        if ((e.target as HTMLInputElement).checked) next.delete(i);
                        else next.add(i);
                        setOff(next);
                      }}
                    />{" "}
                    {p.title || t("sidebar.untitled", "Untitled")}
                    {preview(p.text) !== "" && <small> — {preview(p.text)}</small>}
                  </label>
                </li>
              );
            })}
          </ul>
          <div role="radiogroup" aria-label={t("split.dialog.insertAs", "Insert as")}>
            <label class="dialog-row">
              <input
                type="radio"
                name="split-mode"
                data-testid="split-mode-inline"
                checked={mode === "inline"}
                onChange={() => setMode("inline")}
              />{" "}
              {t("split.dialog.inline", "Embed the notes (shown inline)")}
            </label>
            <label class="dialog-row">
              <input
                type="radio"
                name="split-mode"
                data-testid="split-mode-link"
                checked={mode === "link"}
                onChange={() => setMode("link")}
              />{" "}
              {t("split.dialog.link", "Link to the notes")}
            </label>
          </div>
          <div role="radiogroup" aria-label={t("split.dialog.where", "Put the new notes")}>
            <label class="dialog-row">
              <input
                type="radio"
                name="split-where"
                data-testid="split-where-same"
                checked={where === "same"}
                onChange={() => setWhere("same")}
              />{" "}
              {t("split.dialog.sameGroup", "In the same group")}
            </label>
            <label class="dialog-row">
              <input
                type="radio"
                name="split-where"
                data-testid="split-where-subgroup"
                checked={where === "subgroup"}
                onChange={() => setWhere("subgroup")}
              />{" "}
              {t("split.dialog.subgroup", "In a new subgroup named after this note")}
            </label>
          </div>
          <label class="dialog-row">
            <input
              type="checkbox"
              data-testid="split-topics"
              checked={topics}
              onChange={(e) => setTopics((e.target as HTMLInputElement).checked)}
            />{" "}
            {t("split.dialog.topics", "Give the new notes this note's topics")}
          </label>
        </>
      )}
    </FormDialog>
  );
}

/** After a split: offers to point `[[Note#Heading]]` links of other notes at the notes the headings moved to. */
export function RepointLinksDialog() {
  useLang();
  const [, bump] = useState(0);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const fn = () => {
      setOff(new Set());
      bump((n) => n + 1);
    };
    repointListeners.add(fn);
    return () => void repointListeners.delete(fn);
  }, []);
  const plan = repoint;
  const run = async (): Promise<void> => {
    if (!plan || busy) return;
    setBusy(true);
    const only = new Set(plan.notes.filter((n) => !off.has(n.id)).map((n) => n.id));
    try {
      const r = await applyRepoint(plan, only);
      showToast(
        t("split.repoint.done", "Pointed {n} links at the new notes.", { n: r.links }),
        undefined,
        4000,
      );
    } catch (err) {
      console.warn("split: repointing links failed", err);
    }
    setBusy(false);
    setRepoint(null);
  };
  return (
    <FormDialog
      open={plan !== null}
      testid="split-repoint-dialog"
      title={t("split.repoint.title", "Point links to the new notes")}
      confirm={t("split.repoint.confirm", "Point links")}
      confirmDisabled={busy || !plan || plan.notes.every((n) => off.has(n.id))}
      error={null}
      onCancel={() => setRepoint(null)}
      onSubmit={() => void run()}
    >
      {plan && (
        <>
          <p class="dialog-note">
            {t(
              "split.repoint.note",
              "These notes link to headings that now live in the new notes. Checked notes get their links changed to the new notes; the link text stays as written.",
            )}
          </p>
          <ul class="linktexts-list" data-testid="split-repoint-list">
            {plan.notes.map((n) => (
              <li key={n.id}>
                <label>
                  <input
                    type="checkbox"
                    data-testid="split-repoint-note"
                    checked={!off.has(n.id)}
                    onChange={(e) => {
                      const next = new Set(off);
                      if ((e.target as HTMLInputElement).checked) next.delete(n.id);
                      else next.add(n.id);
                      setOff(next);
                    }}
                  />{" "}
                  {n.title || t("sidebar.untitled", "Untitled")} ({n.count})
                </label>
              </li>
            ))}
          </ul>
        </>
      )}
    </FormDialog>
  );
}
