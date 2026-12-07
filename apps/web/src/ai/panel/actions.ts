// What the AI panel's buttons do, in one place for the docked panel and for the panel's own window: the window sends
// the click to the main window (detach.ts), which runs the same action here. Every write goes through the main
// window's job store and its suggestion code (one writer; accept keeps its stale check and IME commit).
import { isJobFinished, type AiJob, type AiParamKey } from "@postapad/core";
import { t } from "../../i18n";
import { getEntry } from "../../notes/store";
import { acceptSuggestion, rejectSuggestion, type Say } from "../suggest/suggestions";
import { runFindLinks } from "../skills/run";
import { getAiJobs, getAiRuntime } from "./host";
import { continueRequest } from "./continue";
import { openAiParams } from "../params/state";
import { openAiDialog, setAiPanelVisible } from "./state";

/** The panel's buttons. The docked panel calls the main window's actions; the panel window sends messages. */
export interface AiPanelActions {
  accept(jobId: string): void;
  /** Accepts a title suggestion with the title the user chose (or edited). */
  acceptTitle(jobId: string, title: string): void;
  reject(jobId: string): void;
  cancel(jobId: string): void;
  retry(jobId: string): void;
  remove(jobId: string): void;
  /** "Run without exploring" for a find-links job whose model cannot use tools. */
  runPlain(jobId: string): void;
  /** "Continue" on a job whose answer was cut at the length limit. */
  continueJob(jobId: string): void;
  /** Opens the model settings for the job's provider (and its model), at `field`. */
  openParams(jobId: string, field: AiParamKey, model: boolean): void;
  ask(): void;
  /** The title of a note a suggestion mentions ("" = untitled), or null when unknown. */
  noteTitle(noteId: string): string | null;
}

const job = (id: string): AiJob | undefined => getAiJobs().find((j) => j.id === id);

/** The note's title for display ("" = untitled), or null when the note is not known. */
export function noteTitleHere(noteId: string): string | null {
  const e = getEntry(noteId.toUpperCase());
  if (!e) return null;
  return e.untitled ? "" : e.title;
}

export const untitled = (): string => t("sidebar.untitled", "Untitled");

/** The main window's actions; `say` shows the messages of an accept. */
export function mainPanelActions(say?: Say): AiPanelActions {
  const jobs = () => getAiRuntime()?.jobs;
  return {
    accept: (id) => void acceptSuggestion(id, say),
    acceptTitle: (id, title) => void acceptSuggestion(id, say, { title }),
    reject: (id) => rejectSuggestion(id),
    cancel: (id) => jobs()?.cancel(id),
    retry: (id) => jobs()?.retry(id),
    remove: (id) => jobs()?.remove(id),
    runPlain: (id) => {
      const j = job(id);
      if (j?.state !== "error" || j.skillId !== "find-links") return;
      jobs()?.remove(id);
      void runFindLinks({ explore: false, ...(j.noteId ? { noteId: j.noteId } : {}) });
    },
    continueJob: (id) => {
      const j = job(id);
      if (j?.state !== "done" || j.continuable !== true) return;
      const request = continueRequest(j);
      if (!request) return;
      jobs()?.enqueue({
        skillId: j.skillId,
        providerId: j.providerId,
        model: j.model,
        noteId: j.noteId,
        request,
      });
    },
    openParams: (id, field, model) => {
      const j = job(id);
      if (j) openAiParams(j.providerId, model ? j.model : null, field);
    },
    ask: () => {
      setAiPanelVisible(true);
      openAiDialog({ kind: "prompt" });
    },
    noteTitle: noteTitleHere,
  };
}

export function cancelAllJobs(): void {
  getAiRuntime()?.jobs.cancelAll();
}

export function clearFinishedJobs(): void {
  const rt = getAiRuntime();
  for (const j of getAiJobs()) if (isJobFinished(j)) rt?.jobs.remove(j.id);
}
