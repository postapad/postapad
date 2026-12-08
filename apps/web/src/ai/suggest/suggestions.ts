// AI suggestions in the app: what the editor shows inline, and what Accept / Reject do. Suggestions live on the jobs
// (core `suggestion.ts`); nothing here writes before an explicit accept, and an accept that finds the note body
// changed since the job started is refused (never applied over changed text).
//
// - `text-edit` of the note open in the editor: drawn inline (editor/suggestion-extension.ts); Accept applies it as one
//   undo step through a normal editor transaction, so the save path and undo work as for typing.
// - `labels` / `links` cards: their edits are computed on the current body at accept time and applied the same way
//   when the note is open, else written through the note store (with the rev it read).
// - `new-note`: creates a note. `text`: display only.
// Keys: Alt+Enter accepts (a registry command) and Esc rejects (the editor's own key while a suggestion is shown;
// listed as display-only). Both exist only while AI is available.
import {
  acceptInBody,
  applyTextEdits,
  checkTextEdit,
  cleanTitle,
  labelEdits,
  linkEdits,
  noteBody,
  titleBaseMatches,
  titleEdits,
  titleState,
  rebaseTextEdit,
  textHash,
  withBody,
  type AiJob,
  type AiSuggestion,
  type AiTextEdit,
} from "@postapad/core";
import { t } from "../../i18n";
import { registerCommand, registerMenuItems } from "../../commands/registry";
import { getActiveEditor, subscribeActiveEditor } from "../../editor/commands";
import { getBindingStatus, subscribeBinding } from "../../editor/binding";
import type { EditorAdapter } from "../../editor/adapter";
import {
  storedToPos,
  type InlineSuggestion,
  type SuggestionHost,
} from "../../editor/suggestion-extension";
import {
  createNote,
  getEntry,
  getText,
  moveNote,
  openNote,
  patchMetadata,
  saveText,
} from "../../notes/store";
import { showToast } from "../../shell/toast";
import { getAiJobs, getAiRuntime, subscribeAiHost } from "../panel/host";
import { isPending } from "./pending";

type TextEditSuggestion = Extract<AiSuggestion, { kind: "text-edit" }>;

const sameId = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.toUpperCase() === b.toUpperCase();

export { isPending };

/** One accepted part of a long text sent in parts: the body before (hash), the edits applied, the body after. */
export interface AcceptedPart {
  from: string;
  edits: readonly AiTextEdit[];
  to: string;
}

/** Accepted parts per group of split jobs, in the order they were accepted (this session). */
const acceptedParts = new Map<string, AcceptedPart[]>();

/**
 * A part's text edit moved onto the body after the other parts of its text that were accepted since: every part
 * was made on the same body, and accepting one shifts the ranges of the parts after it. Anything else that changed
 * the body still makes it stale. Pure (given the log).
 */
export function currentTextEdit(
  job: AiJob,
  s: TextEditSuggestion,
  log: ReadonlyMap<string, readonly AcceptedPart[]> = acceptedParts,
): TextEditSuggestion {
  let cur = s;
  for (const step of job.part ? (log.get(job.part.group) ?? []) : []) {
    if (step.from !== cur.base) continue;
    const next = rebaseTextEdit(cur, step.edits, step.to);
    if (!next) return s;
    cur = next;
  }
  return cur;
}

/**
 * The waiting text edit for `noteId` to show, or null: the newest one; for a long text sent in parts, its first
 * part still waiting (so the parts come in reading order), moved past the parts already accepted.
 */
export function pendingTextEdit(
  jobs: readonly AiJob[],
  noteId: string | null,
  log: ReadonlyMap<string, readonly AcceptedPart[]> = acceptedParts,
): { job: AiJob; s: TextEditSuggestion } | null {
  let best: { job: AiJob; s: TextEditSuggestion } | null = null;
  const waiting: { job: AiJob; s: TextEditSuggestion }[] = [];
  for (const j of jobs) {
    const s = j.suggestion;
    if (!isPending(j) || s?.kind !== "text-edit" || !sameId(s.noteId, noteId)) continue;
    waiting.push({ job: j, s });
    if (!best || j.seq > best.job.seq) best = { job: j, s };
  }
  const group = best?.job.part?.group;
  if (best && group !== undefined) {
    for (const w of waiting) {
      if (w.job.part?.group === group && w.job.part.index < best.job.part!.index) best = w;
    }
  }
  return best && { job: best.job, s: currentTextEdit(best.job, best.s, log) };
}

/**
 * What the editor draws for `text` (its stored text): the newest waiting text edit of the open note, in editor
 * positions, or a stale marker when the body is not the one the suggestion was made on. Pure.
 */
export function inlineFor(
  text: string,
  noteId: string | null,
  jobs: readonly AiJob[],
): InlineSuggestion | null {
  const hit = pendingTextEdit(jobs, noteId);
  if (!hit) return null;
  const body = noteBody(text);
  const start = text.length - body.length;
  const stale: InlineSuggestion = { id: hit.job.id, changes: [], stale: true };
  if (!checkTextEdit(body, hit.s).ok) return stale;
  const changes = [];
  for (const e of [...hit.s.edits].sort((a, b) => a.from - b.from)) {
    const from = storedToPos(text, start + e.from);
    const to = storedToPos(text, start + e.to);
    if (from === null || to === null) return stale;
    changes.push({ from, to, insert: e.insert });
  }
  return { id: hit.job.id, changes, stale: false };
}

type TitleSuggestion = Extract<AiSuggestion, { kind: "title" }>;

/** The newest waiting title suggestion for `noteId`, or null. */
export function pendingTitle(
  jobs: readonly AiJob[],
  noteId: string | null,
): { job: AiJob; s: TitleSuggestion } | null {
  let best: { job: AiJob; s: TitleSuggestion } | null = null;
  for (const j of jobs) {
    const s = j.suggestion;
    if (!isPending(j) || s?.kind !== "title" || !sameId(s.noteId, noteId)) continue;
    if (!best || j.seq > best.job.seq) best = { job: j, s };
  }
  return best;
}

const find = (jobId: string): AiJob | undefined => getAiJobs().find((j) => j.id === jobId);

/** The editor showing `noteId`, or null. */
function editorFor(noteId: string): EditorAdapter | null {
  const ed = getActiveEditor();
  return ed && sameId(getBindingStatus().id, noteId) ? ed : null;
}

const staleMessage = (): string =>
  t(
    "ai.suggest.stale",
    "The note changed since this suggestion was made, so it was not applied. Run the task again.",
  );
const failedMessage = (): string =>
  t("ai.suggest.failed", "The suggestion could not be applied. The note was not changed.");

/** Shows a message about an accept to the user (a toast here; the AI panel's own window shows it there too). */
export type Say = (message: string) => void;
const toast: Say = (m) => showToast(m);

/** Applies body edits in the open editor: one undo step. False (with a message) when refused. */
function applyInEditor(
  ed: EditorAdapter,
  edits: readonly AiTextEdit[],
  next: string,
  say: Say,
): boolean {
  const text = ed.getValue();
  const start = text.length - noteBody(text).length;
  if (ed.isReadOnly() || !ed.applyBodyEdits(start, edits, text.slice(0, start) + next)) {
    say(failedMessage());
    return false;
  }
  return true;
}

/** Applies edits computed on the current body of a note (open in the editor or not). */
async function applyToNote(
  noteId: string,
  make: (body: string) => AiTextEdit[],
  say: Say,
): Promise<boolean> {
  const ed = editorFor(noteId);
  if (ed) {
    await ed.commitComposition();
    const body = noteBody(ed.getValue());
    const edits = make(body);
    const r = applyTextEdits(body, edits);
    if (!r.ok) {
      say(failedMessage());
      return false;
    }
    return edits.length === 0 || applyInEditor(ed, edits, r.text, say);
  }
  try {
    const { text, rev } = await getText(noteId);
    const body = noteBody(text);
    const edits = make(body);
    const r = applyTextEdits(body, edits);
    if (!r.ok) throw new Error(r.reason);
    if (edits.length > 0) await saveText(noteId, withBody(text, r.text), rev);
    return true;
  } catch {
    say(failedMessage());
    return false;
  }
}

async function acceptTextEdit(job: AiJob, made: TextEditSuggestion, say: Say): Promise<boolean> {
  const s = currentTextEdit(job, made);
  const ed = editorFor(s.noteId);
  if (!ed) {
    // Text edits are reviewed in the note: open it; the suggestion shows inline there.
    await openNote(s.noteId);
    say(t("ai.suggest.review", "Review the suggestion in the note, then accept it there."));
    return false;
  }
  await ed.commitComposition();
  const text = ed.getValue();
  const r = acceptInBody(noteBody(text), s);
  if (!r.ok) {
    say(r.reason === "stale" ? staleMessage() : failedMessage());
    return false;
  }
  if (!applyInEditor(ed, s.edits, r.text, say)) return false;
  if (job.part) {
    const log = acceptedParts.get(job.part.group) ?? [];
    log.push({ from: s.base, edits: s.edits, to: textHash(r.text) });
    acceptedParts.set(job.part.group, log);
  }
  return true;
}

/**
 * Gives the note the chosen title: as its first heading (one undo step in the open note), or, when the note has a
 * `title` property, in that property (what the list shows). Refused over a body that changed since the job started.
 * The file name follows the title through the vault's own "rename on title change" setting, like any title edit.
 */
async function acceptTitle(s: TitleSuggestion, chosen: string, say: Say): Promise<boolean> {
  const title = cleanTitle(chosen);
  if (title === "") {
    say(t("ai.title.empty", "Write a title first."));
    return false;
  }
  const ed = editorFor(s.noteId);
  if (ed) await ed.commitComposition();
  let text: string;
  try {
    text = ed ? ed.getValue() : (await getText(s.noteId)).text;
  } catch {
    say(failedMessage());
    return false;
  }
  if (!titleBaseMatches(text, s.base)) {
    say(staleMessage());
    return false;
  }
  const state = titleState(text);
  if (state.state === "code") {
    say(failedMessage());
    return false;
  }
  if (state.state === "titled" && state.source === "property") {
    try {
      await patchMetadata(s.noteId, { title });
      return true;
    } catch {
      say(failedMessage());
      return false;
    }
  }
  return applyToNote(s.noteId, (body) => titleEdits(body, title), say);
}

const titleOf = (id: string): string | null => {
  const e = getEntry(id.toUpperCase());
  return e && !e.untitled && e.title !== "" ? e.title : null;
};

/** Jobs being accepted right now: a second accept of the same job is a no-op. */
const accepting = new Set<string>();

/**
 * Accepts a job's waiting suggestion. True when it was applied (and recorded as accepted). A suggestion that applied
 * in part is recorded as accepted too (what was written stays; the failed part is reported), so it is never replayed.
 */
export async function acceptSuggestion(
  jobId: string,
  say: Say = toast,
  override: { title?: string } = {},
): Promise<boolean> {
  const job = find(jobId);
  const s = job?.suggestion;
  if (!job || !s || job.decision !== null || !getAiRuntime() || accepting.has(jobId)) return false;
  accepting.add(jobId);
  try {
    let ok = false;
    let partial = false; // something was written although not everything
    switch (s.kind) {
      case "text-edit":
        ok = await acceptTextEdit(job, s, say);
        break;
      case "labels": {
        // The move goes first: a failed move leaves the note untouched; labels are written in the note's new place.
        let moved = s.move === undefined;
        if (s.move !== undefined) {
          try {
            await moveNote(s.noteId, s.move);
            moved = true;
          } catch {
            say(failedMessage());
          }
        }
        if (moved) {
          const labelled = await applyToNote(
            s.noteId,
            (body) => labelEdits(body, s.add, s.remove),
            say,
          );
          ok = labelled;
          partial = !labelled && s.move !== undefined;
        }
        break;
      }
      case "links": {
        const byNote = new Map<string, { toNoteId: string; anchor: string }[]>();
        for (const l of s.links) byNote.set(l.fromNoteId, [...(byNote.get(l.fromNoteId) ?? []), l]);
        ok = true;
        let any = false;
        for (const [from, links] of byNote) {
          // Links the note already has are skipped by linkEdits, so a retry after a partial run changes nothing twice.
          const done = await applyToNote(from, (body) => linkEdits(body, links, titleOf), say);
          any = any || done;
          ok = done && ok;
        }
        partial = !ok && any;
        break;
      }
      case "new-note":
        try {
          await createNote(s.body, { title: s.title, open: false });
          say(t("ai.suggest.created", "Note created."));
          ok = true;
        } catch {
          say(failedMessage());
        }
        break;
      case "title":
        ok = await acceptTitle(s, override.title ?? s.titles[0] ?? "", say);
        break;
      case "text":
        return false; // display only
    }
    if (ok || partial) getAiRuntime()?.jobs.decide(jobId, "accepted");
    return ok;
  } finally {
    accepting.delete(jobId);
  }
}

/** Rejects a job's waiting suggestion: nothing is written, the inline view disappears. */
export function rejectSuggestion(jobId: string): void {
  getAiRuntime()?.jobs.decide(jobId, "rejected");
}

const editorHost: SuggestionHost = {
  current: (text) => inlineFor(text, getBindingStatus().id, getAiJobs()),
  accept: (id) => void acceptSuggestion(id),
  reject: rejectSuggestion,
  labels: () => ({
    accept: t("ai.suggest.accept", "Accept"),
    reject: t("ai.suggest.reject", "Reject"),
    stale: t("ai.suggest.staleShort", "The note changed; this suggestion can't be applied."),
  }),
};

/** What Alt+Enter accepts: the inline suggestion when it is still valid, else the pending title offer (never a stale one). */
export function acceptTarget(
  inline: { id: string; stale: boolean } | null,
  title: { id: string } | null,
): string | null {
  if (inline && !inline.stale) return inline.id;
  return title?.id ?? null;
}

const shown = (): InlineSuggestion | null => getActiveEditor()?.shownSuggestion() ?? null;

/**
 * Inline suggestions and their commands; call only while AI is available (the AI command registration does).
 * Returns the unregister functions.
 */
export function registerSuggestionUi(): (() => void)[] {
  let ed: EditorAdapter | null = null;
  const attach = (): void => {
    const next = getActiveEditor();
    if (next === ed) return;
    ed?.setSuggestionHost(null);
    ed = next;
    ed?.setSuggestionHost(editorHost);
  };
  attach();
  const refresh = (): void => ed?.refreshSuggestion();
  return [
    subscribeActiveEditor(attach),
    subscribeAiHost(refresh),
    subscribeBinding(refresh),
    () => {
      ed?.setSuggestionHost(null);
      ed = null;
    },
    registerCommand({
      id: "ai.acceptSuggestion",
      title: () => t("cmd.ai.acceptSuggestion", "Accept AI suggestion"),
      shortcut: "Alt+Enter",
      noForward: true, // a plugin frame may not trigger this shortcut
      fallThroughWhenDisabled: true,
      enabled: () =>
        shown()?.stale === false || pendingTitle(getAiJobs(), getBindingStatus().id) !== null,
      run: async () => {
        const hit = pendingTitle(getAiJobs(), getBindingStatus().id);
        const id = acceptTarget(shown(), hit ? { id: hit.job.id } : null);
        if (id) await acceptSuggestion(id);
      },
    }),
    registerCommand({
      id: "ai.rejectSuggestion",
      title: () => t("cmd.ai.rejectSuggestion", "Reject AI suggestion"),
      shortcut: "Escape",
      noForward: true, // a plugin frame may not trigger this shortcut
      displayOnly: true, // the editor handles Esc while a suggestion is shown
      enabled: () => shown() !== null,
      run: () => {
        const s = shown();
        if (s) rejectSuggestion(s.id);
      },
    }),
    registerMenuItems("ai", ["-", "ai.acceptSuggestion", "ai.rejectSuggestion"]),
  ];
}
