import { isImeProcessKey } from "../ime-key";
import { useEffect, useRef, useState } from "preact/hooks";
import { t, useLang } from "../i18n";
import { formatShortcut } from "../commands/keymap";
import { isMac } from "../commands/platform";
import { LABEL_COLORS, type LabelColor } from "@postapad/core";
import {
  MAX_SLOTS,
  addLabel,
  checkLabelName,
  moveLabel,
  recolorLabel,
  removeLabel,
  renameLabel,
  slotOf,
  type NameCheck,
} from "./defs";
import {
  allEntries,
  selectedEntry,
  subscribeNotes,
  canWrite,
  getEntry,
  planLabelRewrite,
  renameLabelInNotes,
  type LabelRewritePlan,
  type LabelRewriteResult,
} from "../notes/store";
import { demoteLabel, makeLabel, promoteLocalLabel, removeLocalLabel } from "./run";
import { topBracketWords } from "./promote";
import { previewMerge, type UnmergedCopy } from "./unmerged";
import {
  getLabelDefs,
  getLabelsState,
  mergeUnmerged,
  saveUnmergedAsNote,
  setLabelDefs,
  subscribeLabels,
  type LabelsState,
  type LabelView,
} from "./store";
import { setLabelsDialogOpen, useLabelsDialogOpen } from "./ui";
import "./labels.css";

const colorName = (c: LabelColor): string =>
  ({
    red: t("label.color.red", "Red"),
    orange: t("label.color.orange", "Orange"),
    yellow: t("label.color.yellow", "Yellow"),
    green: t("label.color.green", "Green"),
    blue: t("label.color.blue", "Blue"),
    purple: t("label.color.purple", "Purple"),
    gray: t("label.color.gray", "Gray"),
  })[c];

const problem = (c: NameCheck): string =>
  c === "empty"
    ? t("label.err.empty", "Enter a name.")
    : c === "invalid"
      ? t("label.err.invalid", "A name cannot contain [ ] or line breaks.")
      : t("label.err.duplicate", "That name is already used.");

function save(defs: readonly LabelView[] | readonly { name: string; color: LabelColor }[]): void {
  void setLabelDefs(defs);
}

const problemText = (s: LabelsState): string | null => {
  switch (s.problem) {
    case "invalid-file":
      return t(
        "label.problem.invalid",
        "The label file of this vault (.postapad/labels.json) cannot be read, so the default labels are shown. It is left unchanged; fix it outside the app to edit labels here.",
      );
    case "newer-file":
      return t(
        "label.problem.newer",
        "The label file of this vault was written by a newer version of Postapad. Labels can be used but not changed here.",
      );
    case "unavailable":
      return t("label.problem.unavailable", "The label definitions could not be read.");
    default:
      return null;
  }
};

function UnmergedNotice({ labels, defs }: { labels: LabelsState; defs: readonly LabelView[] }) {
  const [merging, setMerging] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (labels.unmerged.length === 0) return null;
  const act = async (run: () => Promise<boolean>) => {
    setBusy(true);
    setFailed(false);
    const ok = await run().catch(() => false);
    setBusy(false);
    setFailed(!ok);
    if (ok) setMerging(null);
  };
  const can = labels.writer && !busy;
  const item = (c: UnmergedCopy) => {
    const when = c.at > 0 ? new Date(c.at).toLocaleString() : "";
    const names = c.labels?.map((l) => l.name).join(", ") ?? "";
    const preview = merging === c.text && c.labels ? previewMerge(defs, c.labels) : null;
    return (
      <li class="label-unmerged-item" key={c.text} data-testid="label-unmerged-item">
        <div>
          {c.labels
            ? t("label.unmerged.item", "Unsaved definitions {when}: {names}", { when, names })
            : t(
                "label.unmerged.unreadable",
                "Unsaved definitions {when} (not readable as labels)",
                {
                  when,
                },
              )}
        </div>
        {preview && (
          <div class="label-unmerged-preview" data-testid="label-unmerged-preview">
            {preview.added.length === 0 && preview.conflicts.length === 0 && (
              <p>{t("label.unmerged.nothing", "These labels are already defined.")}</p>
            )}
            {preview.added.map((d) => (
              <div key={`+${d.name}`}>
                {t("label.unmerged.add", "+ {name} ({color})", {
                  name: d.name,
                  color: colorName(d.color),
                })}
              </div>
            ))}
            {preview.conflicts.map((r) => (
              <div key={`=${r.name}`} data-testid="label-unmerged-conflict">
                {t("label.unmerged.keep", "= {name}: keeps {kept} (the copy has {other})", {
                  name: r.name,
                  kept: colorName(r.kept),
                  other: colorName(r.other),
                })}
              </div>
            ))}
            <p class="dialog-note" data-testid="label-unmerged-rule">
              {t(
                "label.unmerged.rule",
                "A label that is in both keeps the colour it has now. A new label gets the colour from the first copy that has it.",
              )}
            </p>
            <button
              type="button"
              disabled={!can}
              data-testid="label-unmerged-confirm"
              onClick={() => void act(() => mergeUnmerged(c.text))}
            >
              {t("label.unmerged.confirm", "Merge into the definitions")}
            </button>{" "}
            <button type="button" onClick={() => setMerging(null)}>
              {t("label.unmerged.cancel", "Cancel")}
            </button>
          </div>
        )}
        <div class="label-unmerged-actions">
          <button
            type="button"
            disabled={!can || c.labels === null || labels.problem !== null || merging === c.text}
            data-testid="label-unmerged-merge"
            onClick={() => setMerging(c.text)}
          >
            {t("label.unmerged.merge", "Merge")}
          </button>
          <button
            type="button"
            disabled={!can}
            data-testid="label-unmerged-note"
            onClick={() => void act(() => saveUnmergedAsNote(c.text))}
          >
            {t("label.unmerged.note", "Save as a note")}
          </button>
        </div>
      </li>
    );
  };
  return (
    <div class="label-warning" role="status" data-testid="label-unmerged">
      <p>
        {t(
          "label.unmerged.title",
          "Label definitions from an earlier session could not be saved because the label file changed meanwhile. They are kept here until you merge them or save them as a note.",
        )}
      </p>
      {!labels.writer && (
        <p>
          {t(
            "label.unmerged.readonly",
            "This tab cannot change anything. Merge or save them in the tab that can edit.",
          )}
        </p>
      )}
      <ul class="label-unmerged-list">{labels.unmerged.map(item)}</ul>
      {failed && (
        <p class="label-error" role="alert">
          {t("label.unmerged.failed", "That did not work. The copy is still kept.")}
        </p>
      )}
    </div>
  );
}

interface RenameOffer {
  from: string;
  to: string;
  plan: LabelRewritePlan;
}

function RenameOffer({
  offer,
  busy,
  onChoose,
}: {
  offer: RenameOffer;
  busy: boolean;
  onChoose: (rewrite: boolean | null) => void;
}) {
  return (
    <div class="label-warning" role="alertdialog" data-testid="label-rename-offer">
      <p>
        {t(
          "label.rename.offer",
          "Rewrite [{from}] as [{to}] in your notes too? {occurrences} labels in {notes} notes would change; only the label names are replaced, and labels already marked done stay crossed out.",
          {
            from: offer.from,
            to: offer.to,
            occurrences: offer.plan.occurrences,
            notes: offer.plan.notes,
          },
        )}
      </p>
      <button
        type="button"
        disabled={busy}
        data-testid="label-rename-rewrite"
        onClick={() => onChoose(true)}
      >
        {t("label.rename.rewrite", "Rename and rewrite notes")}
      </button>{" "}
      <button
        type="button"
        disabled={busy}
        data-testid="label-rename-only"
        onClick={() => onChoose(false)}
      >
        {t("label.rename.only", "Rename only")}
      </button>{" "}
      <button
        type="button"
        disabled={busy}
        data-testid="label-rename-cancel"
        onClick={() => onChoose(null)}
      >
        {t("label.rename.cancel", "Cancel")}
      </button>
    </div>
  );
}

/**
 * Confirms making a global label a label of the open note only: every other note keeps its `[name]` text, which is
 * plain text there from then on.
 */
function DemoteConfirm({
  name,
  busy,
  onChoose,
}: {
  name: string;
  busy: boolean;
  onChoose: (ok: boolean) => void;
}) {
  return (
    <div class="label-warning" role="alertdialog" data-testid="label-demote-confirm">
      <p>
        {t(
          "label.demote.confirm",
          "Keep [{name}] as a label only in the open note? Other notes keep the text [{name}], but there it becomes plain text and leaves the dashboard.",
          { name },
        )}
      </p>
      <button
        type="button"
        disabled={busy}
        data-testid="label-demote-ok"
        onClick={() => onChoose(true)}
      >
        {t("label.demote.ok", "Only in this note")}
      </button>{" "}
      <button
        type="button"
        disabled={busy}
        data-testid="label-demote-cancel"
        onClick={() => onChoose(false)}
      >
        {t("label.rename.cancel", "Cancel")}
      </button>
    </div>
  );
}

function RewriteResult({ result, from }: { result: LabelRewriteResult; from: string }) {
  const titles = result.skipped.slice(0, 5).map((id) => getEntry(id)?.title || id);
  const refusedTitles = result.refused.slice(0, 5).map((id) => getEntry(id)?.title || id);
  return (
    <p role="status" data-testid="label-rename-result">
      {t("label.rename.done", "Rewrote {occurrences} labels in {notes} notes.", {
        occurrences: result.occurrences,
        notes: result.notes,
      })}
      {result.skipped.length > 0 && (
        <span data-testid="label-rename-skipped">
          {" "}
          {t(
            "label.rename.skipped",
            "{count} notes changed meanwhile or could not be saved and were left as they were: {titles}",
            { count: result.skipped.length, titles: titles.join(", ") },
          )}
        </span>
      )}
      {result.refused.length > 0 && (
        <span data-testid="label-rename-refused">
          {" "}
          {t(
            "label.rename.refused",
            "{count} notes were left with [{from}] because the new name cannot be used there (a link reference with that name, a name with ~~, or a read-only or newer note): {titles}",
            {
              count: result.refused.length,
              from,
              titles: refusedTitles.join(", ") + (result.refused.length > 5 ? ", ..." : ""),
            },
          )}
        </span>
      )}
    </p>
  );
}

/** Native modal dialog. Name fields commit on `change` (Enter or blur), never per keystroke, so a Korean IME
 * composition is never cut in half by a re-render. */
/** The open note, re-read when the notes change (its `labels` key may be edited while the dialog is open). */
function useNotesSelected() {
  const [entry, setEntry] = useState(selectedEntry());
  useEffect(() => {
    const sync = () => setEntry(selectedEntry());
    const off = subscribeNotes(sync);
    sync();
    return off;
  }, []);
  return entry;
}

/**
 * The open note's own labels (frontmatter `labels`): labels in that note only, never on the dashboard. Each can be
 * made a label of every note, or stop being a label.
 */
function NoteLabels({
  locked,
  noteId,
  names,
}: {
  locked: boolean;
  noteId: string;
  names: readonly string[];
}) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<boolean>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      console.warn("note label change failed", err);
    }
    setBusy(false);
  };
  return (
    <div class="label-local" data-testid="label-local">
      <h3>{t("label.local.title", "Labels in this note only")}</h3>
      {names.length === 0 ? (
        <p class="dialog-note">
          {t(
            "label.local.none",
            "None. Use Labels > Make label in this note only on a [word] in the note.",
          )}
        </p>
      ) : (
        <ul class="label-defs">
          {names.map((name) => (
            <li class="label-def" key={name} data-testid="label-local-item">
              <span class="label-local-name">{`[${name}]`}</span>
              <button
                type="button"
                disabled={locked || busy}
                data-testid="label-local-promote"
                onClick={() => void run(() => promoteLocalLabel(name, noteId))}
              >
                {t("label.local.promote", "Use in all notes")}
              </button>
              <button
                type="button"
                disabled={busy}
                data-testid="label-local-remove"
                onClick={() => void run(() => removeLocalLabel(name, noteId))}
              >
                {t("label.remove", "Remove")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Bracket words used in several notes that are not labels: a collapsed list with "Make label" on each. */
function BracketWords({ locked }: { locked: boolean }) {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <p class="label-bracket-toggle">
        <button type="button" data-testid="label-bracket-toggle" onClick={() => setOpen(true)}>
          {t("label.bracket.show", "Bracket words in your notes")}
        </button>
      </p>
    );
  }
  const globalNames = getLabelDefs().map((d) => d.name);
  const words = topBracketWords(allEntries(), globalNames);
  return (
    <div class="label-bracket" data-testid="label-bracket">
      <p class="dialog-note">
        {t(
          "label.bracket.note",
          "Words in [brackets] that appear in two or more notes. They are plain text until you make them labels.",
        )}
      </p>
      {words.length === 0 ? (
        <p class="dialog-note">{t("label.bracket.none", "Nothing to suggest.")}</p>
      ) : (
        <ul class="label-defs">
          {words.map((w) => (
            <li class="label-def" key={w.name} data-testid="label-bracket-word">
              <span>{`[${w.name}]`}</span>
              <span class="dialog-note">
                {t("label.bracket.count", "{n} notes", { n: w.notes })}
              </span>
              <button
                type="button"
                disabled={locked}
                data-testid="label-bracket-make"
                onClick={() => void makeLabel(w.name)}
              >
                {t("label.bracket.make", "Make label")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function LabelsDialog() {
  useLang();
  const open = useLabelsDialogOpen();
  const ref = useRef<HTMLDialogElement>(null);
  const [defs, setDefs] = useState<readonly LabelView[]>(getLabelDefs());
  const [labels, setLabels] = useState<LabelsState>(getLabelsState());
  const [error, setError] = useState("");
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState<LabelColor>("blue");
  const [offer, setOffer] = useState<RenameOffer | null>(null);
  const [demoting, setDemoting] = useState<string | null>(null);
  const [demoteBusy, setDemoteBusy] = useState(false);
  const [rewriting, setRewriting] = useState(false);
  const [rewritten, setRewritten] = useState<{ result: LabelRewriteResult; from: string } | null>(
    null,
  );
  const mac = isMac();

  useEffect(() => {
    const sync = () => {
      setDefs(getLabelDefs());
      setLabels(getLabelsState());
    };
    const off = subscribeLabels(sync);
    sync(); // the definitions may have loaded between the first render and this subscription
    return off;
  }, []);
  const locked = labels.problem !== null || (labels.source === "vault" && !labels.loaded);
  // The open note, for its own labels; read again on every render (the dialog re-renders on label changes).
  const note = useNotesSelected();
  const warning = problemText(labels);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setError("");
      el.showModal();
    }
    if (!open && el.open) el.close();
  }, [open]);

  const rename = async (i: number, input: HTMLInputElement) => {
    const check = checkLabelName(defs, input.value, i);
    if (check !== "ok") {
      setError(problem(check));
      input.value = defs[i]!.name;
      return;
    }
    setError("");
    setRewritten(null);
    const next = renameLabel(defs, i, input.value);
    const from = defs[i]!.name;
    const to = next[i]!.name;
    if (from === to) return;
    let plan: LabelRewritePlan | null = null;
    if (canWrite()) {
      try {
        plan = await planLabelRewrite(from, to);
      } catch (err) {
        console.warn("could not count the labels to rewrite", err);
      }
    }
    if (plan !== null && plan.occurrences > 0) {
      input.value = from; // shown as it is stored until the user chooses
      setOffer({ from, to, plan });
    } else save(next);
  };
  const choose = async (rewrite: boolean | null) => {
    const o = offer;
    if (!o) return;
    if (rewrite === null) {
      setOffer(null);
      return;
    }
    // The definitions are read again now: they may have changed since the offer was made (another tab).
    const current = getLabelDefs();
    const at = current.findIndex((d) => d.name === o.from);
    if (at < 0 || checkLabelName(current, o.to, at) !== "ok") {
      setOffer(null);
      setError(
        t(
          "label.rename.stale",
          "The label definitions changed meanwhile, so nothing was renamed. Rename it again.",
        ),
      );
      return;
    }
    setRewriting(true);
    try {
      const saved = await setLabelDefs(renameLabel(current, at, o.to));
      if (saved && rewrite)
        setRewritten({ result: await renameLabelInNotes(o.from, o.to), from: o.from });
    } catch (err) {
      console.warn("label rename failed", err);
      setError(t("label.rename.failed", "The notes could not be rewritten."));
    }
    setRewriting(false);
    setOffer(null);
  };
  const confirmDemote = async (ok: boolean, name: string, noteId: string) => {
    if (ok) {
      setDemoteBusy(true);
      try {
        await demoteLabel(name, noteId);
      } catch (err) {
        console.warn("could not keep the label in one note", err);
      }
      setDemoteBusy(false);
    }
    setDemoting(null);
  };
  const add = () => {
    const check = checkLabelName(defs, newName);
    if (check !== "ok") {
      setError(problem(check));
      return;
    }
    setError("");
    save(addLabel(defs, newName, newColor));
    setNewName("");
  };

  return (
    <dialog
      ref={ref}
      class="dialog"
      data-testid="labels-dialog"
      data-backdrop="guard"
      aria-labelledby="labels-title"
      onClose={() => setLabelsDialogOpen(false)}
    >
      {open && (
        <div class="dialog-body labels-dialog">
          <h2 id="labels-title">{t("label.dialog.title", "Label definitions")}</h2>
          <p class="dialog-note">
            {t(
              "label.dialog.note",
              "Only these names are labels when written as [name]. The first {n} get a shortcut. Removing a label does not change your notes: text using that name stays as it is and is no longer shown as a label. When you rename one, you can choose to rewrite it in your notes too.",
              { n: MAX_SLOTS },
            )}
          </p>
          {warning && (
            <p class="label-warning" role="status" data-testid="label-warning">
              {warning}
            </p>
          )}
          <UnmergedNotice labels={labels} defs={defs} />
          {offer && <RenameOffer offer={offer} busy={rewriting} onChoose={(r) => void choose(r)} />}
          {demoting !== null && note && (
            <DemoteConfirm
              name={demoting}
              busy={demoteBusy}
              onChoose={(ok) => void confirmDemote(ok, demoting, note.id)}
            />
          )}
          {rewritten && <RewriteResult result={rewritten.result} from={rewritten.from} />}
          <ul class="label-defs" data-testid="label-defs">
            {defs.map((d, i) => (
              <li class="label-def" key={`${i}:${d.name}`} data-testid="label-def">
                <kbd class="label-slot">
                  {slotOf(defs, i) !== null
                    ? formatShortcut(`Mod+Shift+${slotOf(defs, i)}`, mac)
                    : "-"}
                </kbd>
                <input
                  type="text"
                  value={d.name}
                  disabled={locked}
                  aria-label={t("label.field.name", "Label name")}
                  data-testid="label-name"
                  onChange={(e) => void rename(i, e.currentTarget)}
                />
                <select
                  value={d.color}
                  disabled={locked}
                  aria-label={t("label.field.color", "Colour")}
                  data-testid="label-color"
                  onChange={(e) => save(recolorLabel(defs, i, e.currentTarget.value as LabelColor))}
                >
                  {LABEL_COLORS.map((c) => (
                    <option key={c} value={c}>
                      {colorName(c)}
                    </option>
                  ))}
                </select>
                <span class={`label-swatch label-swatch-${d.color}`} aria-hidden="true" />
                <button
                  type="button"
                  disabled={locked || i === 0}
                  aria-label={t("label.move.up", "Move up")}
                  data-testid="label-up"
                  onClick={() => save(moveLabel(defs, i, i - 1))}
                >
                  ↑
                </button>
                <button
                  type="button"
                  disabled={locked || i === defs.length - 1}
                  aria-label={t("label.move.down", "Move down")}
                  data-testid="label-down"
                  onClick={() => save(moveLabel(defs, i, i + 1))}
                >
                  ↓
                </button>
                {note && (
                  <button
                    type="button"
                    data-testid="label-demote"
                    disabled={locked}
                    title={t(
                      "label.demote.hint",
                      "Keep this label only in the open note. In other notes [{name}] stays as plain text.",
                      { name: d.name },
                    )}
                    onClick={() => setDemoting(d.name)}
                  >
                    {t("label.demote", "This note only")}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="label-remove"
                  disabled={locked}
                  onClick={() => save(removeLabel(defs, i))}
                >
                  {t("label.remove", "Remove")}
                </button>
              </li>
            ))}
          </ul>
          <div class="label-add">
            <input
              type="text"
              value={newName}
              disabled={locked}
              placeholder={t("label.add.placeholder", "New label name")}
              aria-label={t("label.add.placeholder", "New label name")}
              data-testid="label-new-name"
              onInput={(e) => setNewName(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.isComposing && !isImeProcessKey(e)) {
                  e.preventDefault();
                  add();
                }
              }}
            />
            <select
              value={newColor}
              disabled={locked}
              aria-label={t("label.field.color", "Colour")}
              onChange={(e) => setNewColor(e.currentTarget.value as LabelColor)}
            >
              {LABEL_COLORS.map((c) => (
                <option key={c} value={c}>
                  {colorName(c)}
                </option>
              ))}
            </select>
            <button type="button" data-testid="label-add" disabled={locked} onClick={add}>
              {t("label.add", "Add")}
            </button>
          </div>
          {note && <NoteLabels locked={locked} noteId={note.id} names={note.localLabels ?? []} />}
          <BracketWords locked={locked} />
          <p class="label-error" role="alert" data-testid="label-error">
            {error}
          </p>
          <div class="dialog-actions">
            <button type="button" autofocus onClick={() => setLabelsDialogOpen(false)}>
              {t("dialog.close", "Close")}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
